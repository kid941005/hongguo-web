// P7 前端回归（审计修复）：直接抽取 web/app.js 与 web/sw.js 的真实源码在 vm 里执行，不复制实现。
// 运行：node server/tests/p7-frontend.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const APP = fs.readFileSync(path.join(ROOT, 'web', 'app.js'), 'utf8');
const SW = fs.readFileSync(path.join(ROOT, 'web', 'sw.js'), 'utf8');
const CSS = fs.readFileSync(path.join(ROOT, 'web', 'style.css'), 'utf8');
const tick = () => new Promise((resolve) => setImmediate(resolve));
// vm 里创建的对象/数组原型属于另一个 realm，strict deepEqual 前先转成宿主普通值。
const plain = (x) => JSON.parse(JSON.stringify(x));
const flush = async () => { await tick(); await tick(); await tick(); };

function slice(src, startMarker, endMarker) {
  const a = src.indexOf(startMarker);
  assert.ok(a !== -1, '缺少起始锚点：' + startMarker);
  const b = src.indexOf(endMarker, a + startMarker.length);
  assert.ok(b !== -1, '缺少结束锚点：' + endMarker);
  return src.slice(a, b);
}

function makeCtx(extra) {
  const ctx = Object.assign({
    console, URLSearchParams, JSON, Math, Number, String, Object, Array, Promise, Date,
    encodeURIComponent, decodeURIComponent,
  }, extra || {});
  vm.createContext(ctx);
  return ctx;
}
function run(ctx, code, name) {
  vm.runInContext(code, ctx, { filename: name || 'app-extract.js' });
}

// ---------- 极简 DOM ----------
function makeClassList(initial) {
  const set = new Set(String(initial || '').split(/\s+/).filter(Boolean));
  return {
    add(...c) { c.forEach((x) => set.add(x)); },
    remove(...c) { c.forEach((x) => set.delete(x)); },
    contains(c) { return set.has(c); },
    toggle(c, force) { const on = force === undefined ? !set.has(c) : !!force; if (on) set.add(c); else set.delete(c); return on; },
    toString() { return [...set].join(' '); },
  };
}
function matchesSimple(el, s) {
  s = s.trim();
  if (!s) return false;
  const re = /([a-zA-Z][a-zA-Z0-9-]*)|\.([a-zA-Z0-9_-]+)|\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
  let m; let consumed = 0;
  while ((m = re.exec(s))) {
    consumed += m[0].length;
    if (m[1]) { if (el.tagName !== m[1].toUpperCase()) return false; }
    else if (m[2]) { if (!el.classList.contains(m[2])) return false; }
    else if (m[3]) {
      const v = el.getAttribute(m[3]);
      if (m[4] !== undefined) { if (v !== m[4]) return false; }
      else if (v === null) return false;
    }
  }
  return consumed === s.length;
}
function matchesSel(el, sel) { return String(sel).split(',').some((s) => matchesSimple(el, s)); }

function makeNode(tag, doc) {
  const listeners = new Map();
  const attrs = new Map();
  const el = {
    tagName: String(tag).toUpperCase(), nodeType: 1, ownerDocument: doc, parentNode: null, children: [],
    classList: makeClassList(''), style: {}, dataset: {}, _text: '',
    get textContent() { return el._text; },
    set textContent(v) { el._text = String(v); for (const c of el.children.slice()) el.removeChild(c); },
    get className() { return el.classList.toString(); },
    set className(v) { el.classList = makeClassList(String(v)); },
    setAttribute(k, v) { attrs.set(k, String(v)); if (k === 'class') el.className = v; },
    getAttribute(k) { if (attrs.has(k)) return attrs.get(k); return k === 'class' ? el.className : null; },
    hasAttribute(k) { return attrs.has(k); },
    removeAttribute(k) { attrs.delete(k); },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    removeEventListener(type, fn) { const a = listeners.get(type) || []; const i = a.indexOf(fn); if (i !== -1) a.splice(i, 1); },
    dispatch(type, init) {
      const ev = Object.assign({
        type, target: el, currentTarget: el, defaultPrevented: false, _stopped: false, _immediate: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this._stopped = true; },
        stopImmediatePropagation() { this._immediate = true; this._stopped = true; },
      }, init || {});
      for (const fn of (listeners.get(type) || []).slice()) { fn.call(el, ev); if (ev._immediate) break; }
      return ev;
    },
    appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = el; el.children.push(c); return c; },
    removeChild(c) { const i = el.children.indexOf(c); if (i !== -1) { el.children.splice(i, 1); c.parentNode = null; } return c; },
    contains(n) { let p = n; while (p) { if (p === el) return true; p = p.parentNode; } return false; },
    closest(sel) { let p = el; while (p) { if (p.tagName && matchesSel(p, sel)) return p; p = p.parentNode; } return null; },
    matches(sel) { return matchesSel(el, sel); },
    querySelectorAll(sel) { const out = []; const walk = (n) => { for (const c of n.children) { if (matchesSel(c, sel)) out.push(c); walk(c); } }; walk(el); return out; },
    querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
    focus() { if (doc) doc.activeElement = el; },
  };
  return el;
}
function makeDoc() {
  const doc = { activeElement: null, createElement(tag) { return makeNode(tag, doc); } };
  doc.body = makeNode('body', doc);
  doc.activeElement = doc.body;
  doc.querySelectorAll = (sel) => doc.body.querySelectorAll(sel);
  doc.querySelector = (sel) => doc.body.querySelector(sel);
  return doc;
}

// ---------- 假时钟 ----------
function makeClock() {
  let now = 0; let seq = 0; const timers = new Map();
  return {
    setTimeout(fn, ms) { const id = ++seq; timers.set(id, { fn, at: now + (Number(ms) || 0), interval: null }); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn, ms) { const id = ++seq; const every = Number(ms) || 1; timers.set(id, { fn, at: now + every, interval: every }); return id; },
    clearInterval(id) { timers.delete(id); },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const [id, t] of timers) if (t.at <= target && (!next || t.at < next.t.at || (t.at === next.t.at && id < next.id))) next = { id, t };
        if (!next) break;
        now = next.t.at;
        if (next.t.interval != null) next.t.at = now + next.t.interval; else timers.delete(next.id);
        next.t.fn();
      }
      now = target;
    },
    pending() { return timers.size; },
  };
}

// ---------- 测试运行器 ----------
const results = [];
async function test(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log('PASS ' + name); }
  catch (e) { results.push({ ok: false, name }); console.log('FAIL ' + name); console.log('     ' + String((e && e.stack) || e).split('\n').slice(0, 5).join('\n     ')); }
}

// =====================================================================
// P7-FE-01 authUrl
// =====================================================================
await test('P7-FE-01 authUrl：只有真正的 at 查询参数才算已带口令，format=mp4 不再误判；口令编码且拼在 #hash 之前', () => {
  const ctx = makeCtx({ readToken: () => 'tok en/+&=?' });
  run(ctx, slice(APP, '  function authUrl(u) {', '  // 口令落盘/清除'), 'authUrl');
  const auth = ctx.authUrl;
  const enc = encodeURIComponent('tok en/+&=?');
  assert.equal(auth('/api/play?format=mp4'), '/api/play?format=mp4&at=' + enc);
  assert.equal(auth('/api/play'), '/api/play?at=' + enc);
  assert.equal(auth('/api/play?at=old'), '/api/play?at=old');
  assert.equal(auth('/api/play?a=1&at='), '/api/play?a=1&at=');
  assert.equal(auth('/api/play?format=mp4&at=x#f'), '/api/play?format=mp4&at=x#f');
  assert.equal(auth('/api/media?u=1#frag'), '/api/media?u=1&at=' + enc + '#frag');
  assert.equal(auth('/api/media#frag'), '/api/media?at=' + enc + '#frag');
  assert.equal(auth('/api/x?at=1#at=2'), '/api/x?at=1#at=2');
  assert.equal(auth('/other?format=mp4'), '/other?format=mp4');
  assert.equal(auth('https://cdn.example/api/play'), 'https://cdn.example/api/play');
  assert.equal(auth(''), '');
  // 没有口令时原样返回
  const ctx2 = makeCtx({ readToken: () => '' });
  run(ctx2, slice(APP, '  function authUrl(u) {', '  // 口令落盘/清除'), 'authUrl');
  assert.equal(ctx2.authUrl('/api/play?format=mp4'), '/api/play?format=mp4');
  assert.equal(ctx2.authUrl('/api/play'), '/api/play');
  // URLSearchParams 不可用时的正则兜底
  const ctx3 = makeCtx({ readToken: () => 't', URLSearchParams: function () { throw new Error('unsupported'); } });
  run(ctx3, slice(APP, '  function authUrl(u) {', '  // 口令落盘/清除'), 'authUrl');
  assert.equal(ctx3.authUrl('/api/play?format=mp4'), '/api/play?format=mp4&at=t');
  assert.equal(ctx3.authUrl('/api/x?a=1&at=2'), '/api/x?a=1&at=2');
});

// =====================================================================
// P7-FE-02 清空观看历史：远端失败回滚
// =====================================================================
const HIST_SEED = JSON.stringify([{ source: 's', id: '1', pos: 5, at: 100 }, { source: 's', id: '2', pos: 9, at: 200 }]);
function historyRuntime(opts) {
  const store = new Map();
  const localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); }, removeItem: (k) => { store.delete(k); } };
  const calls = { deleteJson: [], toast: [], render: 0, resume: 0 };
  const handlers = {};
  const ctx = makeCtx({
    localStorage, HIST_MAX: 200, HIST_KEY: 'hg_hist_test',
    state: { user: opts.user, histKey: 's|2', detail: { id: '1' } },
    deleteJson: (p) => { calls.deleteJson.push(p); return opts.delResult ? opts.delResult() : Promise.resolve({ ok: true }); },
    toast: (m) => calls.toast.push(m),
    schedulePush: () => {},
    renderHistory: () => { calls.render++; },
    updateResumeBar: () => { calls.resume++; },
    window: { confirm: () => (opts.confirm === undefined ? true : opts.confirm) },
    $: (id) => ({ addEventListener: (t, fn) => { handlers[id] = fn; } }),
  });
  run(ctx, slice(APP, '  function histLoad() {', '  // ---- 账号 / 多设备同步 ----'), 'history');
  run(ctx, slice(APP, "  $('btnHistClear').addEventListener('click', function () {", "  $('btnAccount').addEventListener('click', function () {"), 'btnHistClear');
  return { ctx, store, calls, handlers };
}

await test('P7-FE-02 清空观看历史（已登录，远端成功）：本地立即清空，DELETE /api/me/history 成功后重绘并提示已清空', async () => {
  const rt = historyRuntime({ user: { username: 'u' } });
  rt.store.set('hg_hist_test', HIST_SEED);
  rt.handlers.btnHistClear();
  assert.equal(rt.store.has('hg_hist_test'), false, '确认后本地应先清空');
  assert.equal(rt.ctx.state.histKey, null);
  await flush();
  assert.deepEqual(rt.calls.deleteJson, ['/api/me/history']);
  assert.equal(rt.store.has('hg_hist_test'), false);
  assert.deepEqual(rt.calls.toast, ['已清空观看历史']);
  assert.equal(rt.calls.render, 1);
  assert.equal(rt.calls.resume, 1);
});

await test('P7-FE-03 清空观看历史（已登录，远端失败）：回滚本地快照与 histKey、提示失败并恢复记录显示，不提示已清空', async () => {
  const rt = historyRuntime({ user: { username: 'u' }, delResult: () => Promise.reject(new Error('网络断开')) });
  rt.store.set('hg_hist_test', HIST_SEED);
  rt.handlers.btnHistClear();
  assert.equal(rt.store.has('hg_hist_test'), false);
  await flush();
  assert.deepEqual(rt.calls.deleteJson, ['/api/me/history']);
  assert.ok(rt.store.has('hg_hist_test'), '远端失败必须恢复本地历史');
  assert.deepEqual(JSON.parse(rt.store.get('hg_hist_test')), JSON.parse(HIST_SEED));
  assert.equal(rt.ctx.state.histKey, 's|2', 'histKey 应随快照一起恢复');
  assert.equal(rt.calls.toast.length, 1);
  assert.ok(rt.calls.toast[0].includes('清空同步失败'), rt.calls.toast[0]);
  assert.ok(rt.calls.toast[0].includes('网络断开'), rt.calls.toast[0]);
  assert.ok(rt.calls.toast[0].includes('已恢复记录'), rt.calls.toast[0]);
  assert.ok(!rt.calls.toast.includes('已清空观看历史'));
  assert.equal(rt.calls.render, 1, '回滚完成后应重绘一次把记录显示回来');
  assert.equal(rt.calls.resume, 1);
});

await test('P7-FE-04 清空观看历史（未登录 / 取消确认）：未登录只清本地不调接口；取消确认不改任何状态', async () => {
  const rt = historyRuntime({ user: null });
  rt.store.set('hg_hist_test', HIST_SEED);
  rt.handlers.btnHistClear();
  await flush();
  assert.deepEqual(rt.calls.deleteJson, []);
  assert.equal(rt.store.has('hg_hist_test'), false);
  assert.equal(rt.ctx.state.histKey, null);
  assert.deepEqual(rt.calls.toast, ['已清空观看历史']);
  assert.equal(rt.calls.render, 1);
  const rt2 = historyRuntime({ user: { username: 'u' }, confirm: false });
  rt2.store.set('hg_hist_test', HIST_SEED);
  rt2.handlers.btnHistClear();
  await flush();
  assert.equal(rt2.store.get('hg_hist_test'), HIST_SEED);
  assert.equal(rt2.ctx.state.histKey, 's|2');
  assert.deepEqual(rt2.calls.deleteJson, []);
  assert.deepEqual(rt2.calls.toast, []);
  assert.equal(rt2.calls.render, 0);
});

// =====================================================================
// P7-FE-05 空格快捷键不抢交互控件
// =====================================================================
function keyRuntime() {
  const player = { classList: makeClassList('player') };
  const calls = { toggle: 0, wake: 0, play: 0, pause: 0 };
  const video = { paused: false, currentTime: 0, volume: 1, muted: false, play() { calls.play++; return Promise.resolve(); }, pause() { calls.pause++; } };
  const ctx = makeCtx({ state: {}, $: (id) => (id === 'player' ? player : (id === 'video' ? video : null)), wakePlayerUi: () => { calls.wake++; }, togglePlay: () => { calls.toggle++; } });
  // 同时抽取 capture 与 bubble 两个真实处理器：只测 capture 会漏掉「放行后又在冒泡阶段切播放」。
  run(ctx, slice(APP, '  function onPlayerKeyCapture(e) {', '  // 清晰度写进地址栏'), 'onPlayerKeyCapture');
  return { ctx, calls, player, video };
}
function keyEvent(target, key, extra) {
  return Object.assign({
    key: key === undefined ? ' ' : key, target, ctrlKey: false, metaKey: false, altKey: false, repeat: false,
    defaultPrevented: false, _immediate: false,
    preventDefault() { this.defaultPrevented = true; },
    stopImmediatePropagation() { this._immediate = true; },
  }, extra || {});
}

await test('P7-FE-05 空格快捷键：焦点在按钮/链接/role=button/role=menuitem/tabindex 上时放行给控件自身，其余仍切播放', () => {
  const rt = keyRuntime();
  const doc = makeDoc();
  const mk = (tag) => doc.createElement(tag);
  const btn = mk('button');
  const btnChild = mk('span'); btn.appendChild(btnChild);
  const link = mk('a'); const linkChild = mk('span'); link.appendChild(linkChild);
  const roleBtn = mk('span'); roleBtn.setAttribute('role', 'button'); const roleBtnChild = mk('i'); roleBtn.appendChild(roleBtnChild);
  const menuItem = mk('li'); menuItem.setAttribute('role', 'menuitem'); const menuChild = mk('span'); menuItem.appendChild(menuChild);
  const tabEl = mk('div'); tabEl.setAttribute('tabindex', '0'); const tabChild = mk('span'); tabEl.appendChild(tabChild);
  const slider = mk('div'); slider.setAttribute('role', 'slider'); slider.setAttribute('tabindex', '0');
  const input = mk('input');
  const textarea = mk('textarea');
  const editable = mk('div'); editable.isContentEditable = true;
  for (const t of [btn, btnChild, link, linkChild, roleBtn, roleBtnChild, menuItem, menuChild, tabEl, tabChild, slider, input, textarea, editable]) {
    const ev = keyEvent(t);
    rt.ctx.onPlayerKeyCapture(ev);
    assert.equal(ev.defaultPrevented, false, '不应抢占 ' + t.tagName + (t.getAttribute('role') || '') + (t.getAttribute('tabindex') || ''));
    assert.equal(ev._immediate, false);
  }
  assert.equal(rt.calls.toggle, 0, '交互控件上的空格不得触发播放切换');
  assert.equal(rt.calls.wake, 0);
  // 播放器空白区域 / video 元素：仍然抢占并切播放
  const video = mk('video');
  let ev = keyEvent(video);
  rt.ctx.onPlayerKeyCapture(ev);
  assert.equal(ev.defaultPrevented, true);
  assert.equal(ev._immediate, true);
  assert.equal(rt.calls.toggle, 1);
  assert.equal(rt.calls.wake, 1);
  // 长按 repeat 不再重复切播放
  ev = keyEvent(video, ' ', { repeat: true });
  rt.ctx.onPlayerKeyCapture(ev);
  assert.equal(rt.calls.toggle, 1);
  // 组合键不处理
  ev = keyEvent(video, ' ', { ctrlKey: true });
  rt.ctx.onPlayerKeyCapture(ev);
  assert.equal(ev.defaultPrevented, false);
  assert.equal(rt.calls.toggle, 1);
  // 非空格键不处理
  ev = keyEvent(video, 'Enter');
  rt.ctx.onPlayerKeyCapture(ev);
  assert.equal(ev.defaultPrevented, false);
  // 播放器隐藏时不处理
  rt.player.classList.add('hidden');
  ev = keyEvent(video);
  rt.ctx.onPlayerKeyCapture(ev);
  assert.equal(ev.defaultPrevented, false);
  assert.equal(rt.calls.toggle, 1);
});

await test('P7-FE-05b 空格冒泡阶段：焦点在按钮上不切播放，播放器空白处仍暂停/播放', () => {
  const rt = keyRuntime();
  const doc = makeDoc();
  const btn = doc.createElement('button');
  const child = doc.createElement('span'); btn.appendChild(child);
  for (const t of [btn, child]) {
    const ev = keyEvent(t);
    rt.ctx.onPlayerKeyCapture(ev);
    rt.ctx.onPlayerKey(ev);
    assert.equal(ev.defaultPrevented, false, '控件上的空格应留给按钮默认行为');
    assert.equal(rt.calls.toggle, 0);
    assert.equal(rt.calls.wake, 0, '冒泡处理器不应把控件上的空格当播放快捷键');
    assert.equal(rt.calls.pause + rt.calls.play, 0, '控件上的空格不得暂停/播放视频');
  }
  // 非交互区域：capture 已切播放并 stopImmediatePropagation；直接调用 bubble 也保持原有空格行为。
  rt.video.paused = false;
  let ev = keyEvent(rt.video);
  rt.ctx.onPlayerKey(ev);
  assert.equal(ev.defaultPrevented, true);
  assert.equal(rt.calls.pause, 1);
  rt.video.paused = true;
  ev = keyEvent(rt.video);
  rt.ctx.onPlayerKey(ev);
  assert.equal(rt.calls.play, 1);
  // 其它快捷键（K 等）不受此放行影响；Escape 仍能关闭菜单/播放器。
  rt.video.paused = false;
  rt.ctx.onPlayerKey(keyEvent(btn, 'k'));
  assert.equal(rt.calls.pause, 2, 'K 不是按钮激活键，仍应作为播放快捷键');
});

// =====================================================================
// P7-FE-06 选集格子：并列原生按钮
// =====================================================================
const LINES_DETAIL = {
  id: 'd1', title: '剧', source: 'src',
  lines: [
    { name: '线路A', episodes: [{ name: '第1集' }, { name: '第2集' }, { name: '第3集' }] },
    { name: '线路B', episodes: [{ name: 'B1' }, { name: 'B2' }, { name: 'B3' }, { name: 'B4' }, { name: 'B5' }] },
  ],
};
function epsRuntime(hist) {
  const doc = makeDoc();
  const els = {};
  for (const id of ['dEps', 'dEpCount', 'dEpsSub', 'dLines']) { els[id] = doc.createElement('div'); els[id].id = id; }
  doc.body.appendChild(els.dEps);
  const calls = { play: [], quick: [], dlBtn: 0 };
  const ctx = makeCtx({
    document: doc, $: (id) => els[id] || null,
    state: { viewSource: 'src', line: 0, detail: null },
    histGet: () => hist || null,
    playEpisode: (l, i) => calls.play.push([l, i]),
    quickDownloadEp: (i, node) => calls.quick.push([i, node]),
    updateDownloadBtn: () => { calls.dlBtn++; },
  });
  run(ctx, slice(APP, '  function renderLines(d) {', '  // recovering=true 表示这是假结束后的自动恢复'), 'eps');
  return { ctx, doc, els, calls };
}

await test('P7-FE-06 选集渲染：每集是 .epcell 包装的两个并列原生 button（选集 + 下载），无嵌套交互元素，历史高亮落在 button.ep 上', () => {
  const rt = epsRuntime({ lineIdx: 0, epIdx: 1 });
  rt.ctx.renderEps(LINES_DETAIL, 0);
  const box = rt.els.dEps;
  assert.equal(box.children.length, 3);
  assert.equal(rt.els.dEpCount.textContent, '3');
  assert.equal(rt.els.dEpsSub.textContent, '线路A · 点击任意一集开始播放');
  assert.equal(box.querySelectorAll('[role="button"]').length, 0, '不应再有 role=button 的伪按钮角标');
  for (let i = 0; i < 3; i++) {
    const cell = box.children[i];
    assert.equal(cell.tagName, 'DIV');
    assert.ok(cell.classList.contains('epcell'));
    assert.equal(cell.children.length, 2, '每格应恰好两个子按钮');
    const [ep, dl] = cell.children;
    assert.equal(ep.tagName, 'BUTTON');
    assert.equal(dl.tagName, 'BUTTON');
    assert.ok(ep.classList.contains('ep'));
    assert.ok(dl.classList.contains('epdl'));
    assert.equal(ep.type, 'button');
    assert.equal(dl.type, 'button');
    assert.equal(ep.contains(dl), false, '下载按钮不得嵌在选集按钮内');
    assert.equal(dl.contains(ep), false);
    assert.equal(ep.getAttribute('tabindex'), null, '原生 button 默认可聚焦，不应设 tabindex');
    assert.equal(dl.getAttribute('tabindex'), null);
    assert.equal(ep.getAttribute('role'), null);
    assert.equal(dl.getAttribute('role'), null);
    assert.equal(dl.textContent, '⬇');
    assert.equal(dl.title, '下载本集');
    assert.equal(dl.getAttribute('aria-label'), '下载本集：第' + (i + 1) + '集');
    assert.equal(ep.textContent, '第' + (i + 1) + '集');
  }
  const epClass = (i) => box.children[i].querySelector('.ep').classList;
  assert.ok(epClass(0).contains('seen') && !epClass(0).contains('current'));
  assert.ok(epClass(1).contains('current') && !epClass(1).contains('seen'));
  assert.ok(!epClass(2).contains('current') && !epClass(2).contains('seen'));
  assert.ok(!box.children[0].children[1].classList.contains('seen'), '下载按钮不参与已看/当前高亮');
  // 点下载按钮：只触发单集下载，不触发播放；事件被拦下
  const dl0 = box.children[0].children[1];
  const ev = dl0.dispatch('click');
  assert.equal(ev.defaultPrevented, true);
  assert.equal(ev._stopped, true);
  assert.deepEqual(rt.calls.quick, [[0, dl0]]);
  assert.equal(rt.calls.play.length, 0);
  // 点选集按钮：只触发播放
  box.children[2].children[0].dispatch('click');
  assert.deepEqual(rt.calls.play, [[0, 2]]);
  assert.equal(rt.calls.quick.length, 1);
  // 无剧集名时回退「第 N 集」
  rt.ctx.renderEps({ id: 'x', lines: [{ name: 'L', episodes: [{}, {}] }] }, 0);
  assert.equal(rt.els.dEps.children.length, 2);
  assert.equal(rt.els.dEps.children[0].children[1].getAttribute('aria-label'), '下载本集：第 1 集');
  assert.equal(rt.els.dEps.children[1].children[1].getAttribute('aria-label'), '下载本集：第 2 集');
});

await test('P7-FE-07 markActiveEp：在 .epcell 包装结构下正确切换 .current/.seen；线路不一致时全部清除；兼容旧的裸 button.ep 结构', () => {
  const rt = epsRuntime(null);
  rt.ctx.renderEps(LINES_DETAIL, 0);
  const ep = (i) => rt.els.dEps.children[i].querySelector('.ep');
  rt.ctx.markActiveEp(0, 2);
  assert.ok(ep(0).classList.contains('seen'));
  assert.ok(ep(1).classList.contains('seen'));
  assert.ok(ep(2).classList.contains('current'));
  assert.ok(!ep(0).classList.contains('current'));
  assert.ok(!rt.els.dEps.children[2].children[1].classList.contains('current'));
  // 换到另一条线路后标记：state.line 与 lineIdx 不一致 → 全部清掉
  rt.ctx.state.line = 1;
  rt.ctx.markActiveEp(0, 1);
  for (let i = 0; i < 3; i++) { assert.ok(!ep(i).classList.contains('current')); assert.ok(!ep(i).classList.contains('seen')); }
  // 旧结构兼容：直接子元素就是 button.ep
  rt.ctx.state.line = 0;
  rt.els.dEps.textContent = '';
  const legacy0 = rt.doc.createElement('button'); legacy0.className = 'ep'; legacy0.textContent = '1';
  const legacy1 = rt.doc.createElement('button'); legacy1.className = 'ep'; legacy1.textContent = '2';
  rt.els.dEps.appendChild(legacy0); rt.els.dEps.appendChild(legacy1);
  rt.ctx.markActiveEp(0, 1);
  assert.ok(legacy0.classList.contains('seen'));
  assert.ok(legacy1.classList.contains('current'));
});

await test('P7-FE-08 renderLines：切换线路后同步重绘选集并刷新下载按钮（按钮集数与提交线路一致）', () => {
  const rt = epsRuntime(null);
  rt.ctx.state.line = 0;
  rt.ctx.renderLines(LINES_DETAIL);
  assert.equal(rt.els.dLines.children.length, 2);
  assert.equal(rt.els.dLines.children[0].textContent, '线路A（3）');
  assert.equal(rt.els.dLines.children[1].textContent, '线路B（5）');
  assert.ok(rt.els.dLines.children[0].classList.contains('active'));
  assert.ok(!rt.els.dLines.children[1].classList.contains('active'));
  assert.equal(rt.calls.dlBtn, 0);
  rt.els.dLines.children[1].dispatch('click');
  assert.equal(rt.ctx.state.line, 1);
  assert.ok(rt.els.dLines.children[1].classList.contains('active'));
  assert.ok(!rt.els.dLines.children[0].classList.contains('active'));
  assert.equal(rt.calls.dlBtn, 1, '切换线路必须调用 updateDownloadBtn');
  assert.equal(rt.els.dEps.children.length, 5, '切换线路应重绘为新线路的 5 集');
  assert.equal(rt.els.dEpCount.textContent, '5');
  assert.ok(rt.els.dEpsSub.textContent.includes('线路B'));
  // 单线路不渲染切换条
  rt.ctx.renderLines({ id: 'd2', lines: [LINES_DETAIL.lines[0]] });
  assert.equal(rt.els.dLines.children.length, 0);
});

// =====================================================================
// P7-FE-09 / 10 下载面板
// =====================================================================
function dlRuntime() {
  const doc = makeDoc();
  const box = doc.createElement('div'); box.id = 'dlList'; doc.body.appendChild(box);
  const calls = { toast: [], post: [], del: [], close: 0, openPlayer: [], refresh: 0 };
  let postImpl = () => Promise.resolve({});
  let confirmImpl = () => true;
  const ctx = makeCtx({
    document: doc, dlNfoBusy: {}, window: { confirm: (m) => confirmImpl(m) },
    $: (id) => (id === 'dlList' ? box : null),
    makeCover: (c) => { const d = doc.createElement('div'); d.className = 'cover'; d.setAttribute('data-cover', c || ''); return d; },
    dlStatusText: (t) => '状态:' + t.status,
    dlNfoModeText: (mode) => ({ movie: '全集长视频', episodes: '分集保留' }[mode] || '下载目录内直接生成'),
    fmtSize: (n) => String(n) + 'B',
    closeDownloads: () => { calls.close++; },
    openPlayer: (...a) => calls.openPlayer.push(a),
    postJson: (p, b) => { calls.post.push([p, b]); return postImpl(p, b); },
    deleteJson: (p) => { calls.del.push(p); return Promise.resolve({}); },
    refreshDownloads: () => { calls.refresh++; },
    toast: (m) => calls.toast.push(m),
  });
  run(ctx, slice(APP, '  function dlAction(text, cls, fn, act) {', '  function renderMediaList(boxId, items, kind) {'), 'renderDownloads');
  run(ctx, slice(APP, '  var dlNfoBusy = {};', '  // act 写到 data-dl-act'), 'generateNfoForTask');
  return { ctx, doc, box, calls, setPost(fn) { postImpl = fn; }, setConfirm(fn) { confirmImpl = fn; } };
}
function mkTask(id, status, extra) {
  return Object.assign({
    id, title: '剧-' + id, status, cover: '/c/' + id + '.jpg', dir: '/data/downloads/' + id,
    retryable: ['failed', 'canceled', 'interrupted'].includes(status),
    progress: { done: 1, total: 3, failed: 0, bytes: 1000, percent: 33.3 },
    episodes: [{ status: 'done' }, { status: 'done' }, { status: 'running' }],
    updatedAt: 1000,
  }, extra || {});
}
const actList = (row) => row.querySelectorAll('[data-dl-act]').map((b) => b.getAttribute('data-dl-act') + ':' + b.textContent);

await test('P7-FE-09 下载面板渲染：行带 data-dl-id、按钮带 data-dl-act，按状态给出操作；全部走 textContent 不解析 HTML', () => {
  const rt = dlRuntime();
  const tasks = [
    mkTask('t-run', 'running'),
    mkTask('t-done', 'done', { merged: { status: 'done', bytes: 5000, duration: 61.2, file: '/api/downloads/t-done/merged' }, progress: { done: 3, total: 3, failed: 0, bytes: 5000, percent: 100 } }),
    mkTask('t-fail', 'failed', { error: '上游 403', progress: { done: 1, total: 3, failed: 1, bytes: 100, percent: 33 } }),
    mkTask('t-q', 'queued', { progress: { done: 0, total: 2, failed: 0, bytes: 0, percent: 0 } }),
    mkTask('t-cancel', 'canceled', { merged: { status: 'done', bytes: 10, duration: 1, file: '/x' } }),
  ];
  rt.ctx.renderDownloads(tasks);
  const box = rt.box;
  assert.equal(box.children.length, 5);
  const row = (i) => box.children[i];
  assert.deepEqual(box.children.map((r) => r.getAttribute('data-dl-id')), ['t-run', 't-done', 't-fail', 't-q', 't-cancel']);
  assert.deepEqual(actList(row(0)), ['cancel:取消']);
  assert.deepEqual(actList(row(1)), ['merged:▶ 长视频', 'nfo:生成 NFO', 'delete:删除']);
  assert.deepEqual(actList(row(2)), ['nfo:生成 NFO', 'retry:重试', 'delete:删除']);
  assert.deepEqual(actList(row(3)), ['cancel:取消'], '排队中与运行中一致：只能取消，不能显示必被服务端 BUSY 拒绝的删除');
  assert.deepEqual(actList(row(4)), ['merged:▶ 长视频', 'nfo:生成 NFO', 'retry:重试', 'delete:删除']);
  for (const b of box.querySelectorAll('[data-dl-act]')) { assert.equal(b.tagName, 'BUTTON'); assert.equal(b.type, 'button'); assert.equal(b.getAttribute('tabindex'), null); }
  assert.equal(row(0).querySelector('.histtitle').textContent, '剧-t-run');
  assert.equal(row(0).querySelector('.dlbadge').textContent, '状态:running');
  assert.equal(row(0).querySelector('.dlmeta').textContent, '1/3 集 · 1000B');
  assert.equal(row(1).querySelector('.dlmeta').textContent, '3/3 集 · 5000B · 长视频 5000B · 61s');
  assert.equal(row(0).querySelector('.histfill').style.width, '33.3%');
  assert.equal(row(2).querySelector('.dlfailure').textContent, '上游 403');
  assert.equal(row(2).querySelector('.dlpath').textContent, '/data/downloads/t-fail');
  assert.equal(row(0).querySelector('.dlfailure'), null);
  // 进度百分比夹紧
  rt.ctx.renderDownloads([mkTask('t-a', 'running', { progress: { done: 0, total: 1, percent: 250 } }), mkTask('t-b', 'running', { progress: { done: 0, total: 1, percent: -5 } }), mkTask('t-c', 'running', { progress: { done: 0, total: 1, percent: 'abc' } })]);
  assert.equal(rt.box.children[0].querySelector('.histfill').style.width, '100%');
  assert.equal(rt.box.children[1].querySelector('.histfill').style.width, '0%');
  assert.equal(rt.box.children[2].querySelector('.histfill').style.width, '0%');
  // 标题/错误/路径里的 HTML 只当文本
  const evil = '<img src=x onerror=alert(1)>';
  rt.ctx.renderDownloads([mkTask('t-x', 'failed', { title: evil, error: '<script>alert(2)</script>', dir: '<b>d</b>', cover: '"><svg onload=alert(3)>' })]);
  const xr = rt.box.children[0];
  assert.equal(xr.querySelector('img'), null);
  assert.equal(xr.querySelector('script'), null);
  assert.equal(xr.querySelector('b'), null);
  assert.equal(xr.querySelector('svg'), null);
  assert.equal(xr.querySelector('.histtitle').textContent, evil);
  assert.equal(xr.querySelector('.dlfailure').textContent, '<script>alert(2)</script>');
  assert.equal(xr.querySelector('.dlpath').textContent, '<b>d</b>');
  // episodes/progress 缺失也不崩
  const bare = { id: 't-bare', status: 'queued', title: 'bare' };
  rt.ctx.renderDownloads([bare]);
  assert.equal(rt.box.children.length, 1);
  assert.equal(rt.box.children[0].getAttribute('data-dl-id'), 't-bare');
});

await test('P7-FE-10 下载面板轮询不打断焦点：数据未变不重绘（节点与焦点原样保留）；数据变化重建后按任务+按钮还原焦点', () => {
  const rt = dlRuntime();
  const make = () => [mkTask('t-run', 'running'), mkTask('t-q', 'queued')];
  rt.ctx.renderDownloads(make());
  const row0 = rt.box.children[0];
  const btn0 = row0.querySelector('[data-dl-act="cancel"]');
  btn0.focus();
  assert.equal(rt.doc.activeElement, btn0);
  // 仅易变字段变化（updatedAt/pid/心跳/速度等）→ 签名一致，不重建 DOM
  const same = make();
  same[0].updatedAt = 99999; same[0].pid = 4321; same[0].startedAt = 123; same[0].heartbeat = 'x'; same[0].speed = '9MB/s'; same[0].eta = 3; same[0].progress.speed = '1MB/s'; same[0].extra = { a: 1 };
  same[1].updatedAt = 88888; same[1].order = 7;
  rt.ctx.renderDownloads(same);
  assert.equal(rt.box.children[0], row0, '数据未变不应重建行节点');
  assert.equal(rt.box.children[0].querySelector('[data-dl-act="cancel"]'), btn0);
  assert.equal(rt.doc.activeElement, btn0, '数据未变时焦点必须原样保留');
  // 进度变化 → 重建，但焦点按 data-dl-id + data-dl-act 还原到新按钮
  const changed = make();
  changed[0].progress = { done: 2, total: 3, failed: 0, bytes: 2000, percent: 66.6 };
  rt.ctx.renderDownloads(changed);
  const newRow0 = rt.box.children[0];
  assert.notEqual(newRow0, row0, '进度变化应重建行');
  const newBtn0 = newRow0.querySelector('[data-dl-act="cancel"]');
  assert.notEqual(newBtn0, btn0);
  assert.equal(rt.doc.activeElement, newBtn0, '重建后焦点应还原到同一任务的同一操作按钮');
  assert.equal(rt.doc.activeElement.closest('[data-dl-id]').getAttribute('data-dl-id'), 't-run');
  assert.equal(newRow0.querySelector('.histfill').style.width, '66.6%');
  assert.equal(newRow0.querySelector('.dlmeta').textContent, '2/3 集 · 2000B');
  // 排队行只可取消（无可用的删除按钮）；变为 failed 后才出现删除。
  assert.equal(rt.box.children[1].querySelector('[data-dl-act="delete"]'), null);
  const next = changed.map((t) => Object.assign({}, t));
  next[1].status = 'failed';
  rt.ctx.renderDownloads(next);
  const delQ = rt.box.children[1].querySelector('[data-dl-act="delete"]');
  assert.ok(delQ, 'failed 任务应提供删除'); delQ.focus();
  // 状态变化但按钮仍存在（failed → interrupted 仍有删除）→ 焦点还原到 t-q 的删除
  const nextRetry = next.map((t) => Object.assign({}, t));
  nextRetry[1].status = 'interrupted';
  rt.ctx.renderDownloads(nextRetry);
  const restored = rt.doc.activeElement;
  assert.equal(restored.getAttribute('data-dl-act'), 'delete');
  assert.equal(restored.closest('[data-dl-id]').getAttribute('data-dl-id'), 't-q');
  assert.equal(rt.box.contains(restored), true);
  // 按钮消失（failed → running 后没有「删除」）：不抛错、不把焦点错误地放到别处
  const next2 = nextRetry.map((t) => Object.assign({}, t));
  next2[1].status = 'running';
  rt.ctx.renderDownloads(next2);
  assert.equal(rt.box.contains(rt.doc.activeElement), false, '原按钮已不存在时不应把焦点放到别的按钮上');
  // 焦点在面板外：重建不得改动外部焦点
  const outside = rt.doc.createElement('button'); rt.doc.body.appendChild(outside); outside.focus();
  const next3 = next2.map((t) => Object.assign({}, t));
  next3[0].progress = { done: 3, total: 3, failed: 0, bytes: 3000, percent: 100 };
  rt.ctx.renderDownloads(next3);
  assert.equal(rt.doc.activeElement, outside);
});

await test('P7-FE-11 下载面板空态与操作回调：空列表占位不重复重建；取消/重试/删除/长视频按钮回调参数与接口路径正确', async () => {
  const rt = dlRuntime();
  rt.ctx.renderDownloads([]);
  assert.equal(rt.box.children.length, 1);
  const ph = rt.box.children[0];
  assert.ok(ph.classList.contains('srcloading'));
  assert.ok(ph.textContent.includes('还没有下载任务'));
  rt.ctx.renderDownloads([]);
  assert.equal(rt.box.children[0], ph, '空态未变不应重建');
  rt.ctx.renderDownloads(undefined);
  assert.equal(rt.box.children[0], ph);
  rt.ctx.renderDownloads([mkTask('t-run', 'running')]);
  assert.equal(rt.box.children.length, 1);
  assert.ok(rt.box.children[0].classList.contains('dlrow'));
  rt.ctx.renderDownloads([]);
  assert.ok(rt.box.children[0].classList.contains('srcloading'));
  // 取消：确认后才发请求
  rt.ctx.renderDownloads([mkTask('t-run', 'running')]);
  let cancelBtn = rt.box.children[0].querySelector('[data-dl-act="cancel"]');
  rt.setConfirm(() => false);
  cancelBtn.dispatch('click');
  assert.equal(rt.calls.post.length, 0);
  rt.setConfirm(() => true);
  cancelBtn.dispatch('click');
  await flush();
  assert.deepEqual(plain(rt.calls.post[0]), ['/api/downloads/t-run/cancel', {}]);
  assert.ok(rt.calls.toast.includes('已请求取消'));
  assert.ok(rt.calls.refresh >= 1);
  // 重试 / 删除
  rt.ctx.renderDownloads([mkTask('t-fail', 'failed')]);
  rt.box.children[0].querySelector('[data-dl-act="retry"]').dispatch('click');
  await flush();
  assert.deepEqual(plain(rt.calls.post[1]), ['/api/downloads/t-fail/retry', {}]);
  assert.ok(rt.calls.toast.includes('已重新排队'));
  rt.box.children[0].querySelector('[data-dl-act="delete"]').dispatch('click');
  await flush();
  assert.deepEqual(rt.calls.del, ['/api/downloads/t-fail']);
  assert.ok(rt.calls.toast.includes('已删除'));
  // 长视频播放
  rt.ctx.renderDownloads([mkTask('t-done', 'done', { merged: { status: 'done', bytes: 5000, duration: 61.2, file: '/api/downloads/t-done/merged' } })]);
  rt.box.children[0].querySelector('[data-dl-act="merged"]').dispatch('click');
  assert.equal(rt.calls.close, 1);
  assert.deepEqual(plain(rt.calls.openPlayer[0]), ['/api/downloads/t-done/merged', 'mp4', 0, false, null, { title: '剧-t-done（合并长视频）' }]);
  // 失败回调提示服务端 message
  rt.setPost(() => Promise.reject(new Error('任务不存在')));
  rt.ctx.renderDownloads([mkTask('t-f2', 'failed')]);
  rt.box.children[0].querySelector('[data-dl-act="retry"]').dispatch('click');
  await flush();
  assert.equal(rt.calls.toast[rt.calls.toast.length - 1], '任务不存在');
});

// =====================================================================
// P7-FE-12 下载入口跟随当前线路
// =====================================================================
const DL_DETAIL = {
  id: 'd1', source: 'src', title: '剧A', finished: true, builtin: true,
  lines: [
    { name: '线路A', episodes: [{ name: 'A1' }] },
    { name: '线路B', episodes: [{ name: 'B1' }, { name: 'B2' }, { name: 'B3' }, { name: 'B4' }, { name: 'B5' }] },
  ],
};
function dlModalRuntime() {
  const doc = makeDoc();
  const ids = ['dDownload', 'dlTitle', 'dlHint', 'dlQualityWrap', 'dlQuality', 'dlMerge', 'dlScopeAll', 'dlScopeOne', 'dlMsg', 'btnDlOk', 'downloadModal', 'dlSaveWrap', 'dlSaveSubdir', 'dlThreadsWrap', 'dlThreads', 'dlDefaultThreads'];
  const els = {};
  for (const id of ids) {
    const e = doc.createElement('div'); e.id = id;
    if (id === 'downloadModal') e.className = 'modal hidden';
    if (id === 'dlMerge') { e.checked = false; e.disabled = false; }
    if (id === 'dlQuality') e.value = 'auto';
    if (id === 'dlThreads') e.value = '4';
    if (id === 'dlDefaultThreads') e.value = '4';
    if (id === 'dlSaveSubdir') { e.value = ''; e.dataset = {}; }
    els[id] = e;
  }
  const calls = { toast: [], post: [], closeMenus: 0, closeMobile: 0, openDownloads: 0 };
  const store = new Map();
  let postImpl = () => Promise.resolve({});
  const ctx = makeCtx({
    document: doc,
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); }, removeItem: (k) => store.delete(k) },
    $: (id) => els[id] || null,
    state: { line: 0, detail: null, viewSource: 'src', source: 'src' },
    dlScope: 'all', dlSettings: null,
    toast: (m) => calls.toast.push(m),
    closeMenus: () => { calls.closeMenus++; }, closeMobileMenu: () => { calls.closeMobile++; },
    loadDlSettings: () => {}, api: () => Promise.resolve({}),
    currentEpIndex: (total) => total * 10,
    postJson: (p, b) => { calls.post.push([p, b]); return postImpl(p, b); },
    openDownloads: () => { calls.openDownloads++; },
  });
  run(ctx, slice(APP, '  // 当前线路：下载按钮/下载弹窗/提交/单集下载必须看同一条线路（state.line），', '  function loadDlSettings() {'), 'downloads-line');
  run(ctx, slice(APP, '  function quickDownloadEp(epIdx, node) {', '  function openDownloads() {'), 'quickDownloadEp');
  return { ctx, els, calls, doc, store, setPost(fn) { postImpl = fn; } };
}

await test('P7-FE-12 下载按钮：集数/文案/标题始终取当前线路（state.line），越界回退首线路，空线路或未打开详情时隐藏', () => {
  const rt = dlModalRuntime();
  const d = JSON.parse(JSON.stringify(DL_DETAIL));
  rt.ctx.state.detail = d;
  rt.ctx.state.line = 1;
  rt.ctx.updateDownloadBtn();
  assert.equal(rt.els.dDownload.classList.contains('hidden'), false);
  assert.equal(rt.els.dDownload.textContent, '⬇ 下载全集');
  assert.equal(rt.els.dDownload.title, '已完结：下载全部 5 集（可合并为长视频）');
  rt.ctx.state.line = 0;
  rt.ctx.updateDownloadBtn();
  assert.equal(rt.els.dDownload.title, '已完结：下载全部 1 集（可合并为长视频）');
  rt.ctx.state.line = 7;
  rt.ctx.updateDownloadBtn();
  assert.equal(rt.els.dDownload.title, '已完结：下载全部 1 集（可合并为长视频）', '越界时回退首线路');
  rt.ctx.state.line = 1;
  d.finished = false;
  rt.ctx.updateDownloadBtn();
  assert.equal(rt.els.dDownload.textContent, '⬇ 下载');
  assert.equal(rt.els.dDownload.title, '下载当前已更新的 5 集');
  d.lines[1].episodes = [];
  rt.ctx.updateDownloadBtn();
  assert.equal(rt.els.dDownload.classList.contains('hidden'), true);
  rt.ctx.state.detail = null;
  rt.ctx.updateDownloadBtn();
  assert.equal(rt.els.dDownload.classList.contains('hidden'), true);
});

await test('P7-FE-13 下载弹窗与提交：提示集数/范围/合并默认值/清晰度均按当前线路；提交的 episodes 索引与 merge 判定用当前线路集数', async () => {
  const rt = dlModalRuntime();
  const d = JSON.parse(JSON.stringify(DL_DETAIL));
  rt.ctx.state.detail = d;
  const els = rt.els;
  rt.ctx.state.line = 1;
  rt.ctx.openDownloadModal();
  assert.equal(els.downloadModal.classList.contains('hidden'), false);
  assert.equal(els.dlTitle.textContent, '下载 · 剧A');
  assert.equal(els.dlHint.textContent, '共 5 集，下载在服务端后台进行，保存到已配置的下载目录（默认 data/downloads）；关闭页面不影响进度。');
  assert.equal(els.dlScopeAll.textContent, '全集（5 集）');
  assert.equal(els.dlScopeOne.textContent, '仅当前集（第 51 集）');
  assert.equal(els.dlMerge.checked, true);
  assert.equal(els.dlMerge.disabled, false);
  assert.equal(rt.ctx.dlScope, 'all');
  assert.ok(els.dlScopeAll.classList.contains('active'));
  assert.equal(rt.calls.closeMenus, 1);
  // 第 0 线路只有 1 集：不默认合并
  rt.ctx.state.line = 0;
  rt.ctx.openDownloadModal();
  assert.equal(els.dlHint.textContent.indexOf('共 1 集'), 0);
  assert.equal(els.dlScopeAll.textContent, '全集（1 集）');
  assert.equal(els.dlScopeOne.textContent, '仅当前集（第 11 集）');
  assert.equal(els.dlMerge.checked, false);
  // 提交：线路 1（5 集），全集合并且选 1080p
  rt.ctx.state.line = 1;
  rt.ctx.openDownloadModal();
  els.dlQuality.value = '1080p';
  els.dlMerge.checked = true;
  rt.ctx.submitDownload();
  assert.equal(els.btnDlOk.disabled, true);
  assert.equal(els.dlMsg.textContent, '正在创建下载任务…');
  await flush();
  assert.equal(Object.prototype.hasOwnProperty.call(plain(rt.calls.post[0])[1], 'threads'), false, '既无浏览器线程偏好也无已加载的服务端设置时不得提交 threads，由后端使用持久化默认值');
  assert.deepEqual(plain(rt.calls.post[0]), ['/api/downloads', { source: 'src', id: 'd1', mode: 'all', merge: true, quality: '1080p', subdir: 'downloads' }]);
  assert.equal(els.btnDlOk.disabled, false);
  assert.equal(els.downloadModal.classList.contains('hidden'), true);
  assert.equal(rt.calls.toast[rt.calls.toast.length - 1], '已开始下载全集，完成后合并为长视频');
  assert.equal(rt.calls.openDownloads, 1);
  assert.equal(rt.store.get('hg_dl_quality'), '1080p');
  // 线路 0（1 集）：即使勾选也不合并
  rt.ctx.state.line = 0;
  rt.ctx.openDownloadModal();
  els.dlMerge.checked = true;
  rt.ctx.submitDownload();
  await flush();
  assert.deepEqual(plain(rt.calls.post[1]), ['/api/downloads', { source: 'src', id: 'd1', mode: 'all', merge: false, quality: '1080p', subdir: 'downloads' }]);
  assert.equal(rt.calls.toast[rt.calls.toast.length - 1], '已开始下载全集');
  // 仅当前集：索引按当前线路集数计算
  rt.ctx.state.line = 1;
  rt.ctx.openDownloadModal();
  rt.ctx.setDlScope('one');
  assert.equal(els.dlMerge.disabled, true);
  assert.equal(els.dlMerge.checked, false);
  assert.ok(els.dlScopeOne.classList.contains('active'));
  rt.ctx.submitDownload();
  await flush();
  assert.deepEqual(plain(rt.calls.post[2]), ['/api/downloads', { source: 'src', id: 'd1', mode: 'episodes', episodes: [50], quality: '1080p', subdir: 'downloads' }]);
  assert.equal(rt.calls.toast[rt.calls.toast.length - 1], '已开始下载当前集');
  rt.ctx.state.line = 0;
  rt.ctx.openDownloadModal();
  rt.ctx.setDlScope('one');
  rt.ctx.submitDownload();
  await flush();
  assert.deepEqual(plain(rt.calls.post[3]), ['/api/downloads', { source: 'src', id: 'd1', mode: 'episodes', episodes: [10], quality: '1080p', subdir: 'downloads' }]);
  // 非内置源：不带 quality/threads，弹窗隐藏清晰度与线程选择
  d.builtin = false;
  rt.ctx.state.line = 1;
  rt.ctx.openDownloadModal();
  assert.equal(els.dlQualityWrap.style.display, 'none');
  assert.equal(els.dlQuality.value, 'auto');
  assert.equal(els.dlThreadsWrap.style.display, 'none', '非内置源隐藏线程选择');
  els.dlMerge.checked = true;
  rt.ctx.submitDownload();
  await flush();
  assert.deepEqual(plain(rt.calls.post[4]), ['/api/downloads', { source: 'src', id: 'd1', mode: 'all', merge: true, subdir: 'downloads' }]);
  // 线程选择（仅内置源）与本次保存位置：内置源带 body.threads 与 body.subdir，并记住线程
  d.builtin = true;
  rt.ctx.state.line = 1;
  rt.ctx.openDownloadModal();
  assert.equal(els.dlThreadsWrap.style.display, '', '内置源显示线程选择');
  assert.equal(els.dlThreads.value, '4', '未记住时默认 4 线程');
  assert.equal(els.dlSaveSubdir.value, 'downloads', '保存位置默认回填当前下载子目录');
  // 真实交互中 #dlThreads 的 change 监听会写入 localStorage；本轮测试切片未注册底部监听，这里直接模拟用户选了 8 线程。
  els.dlThreads.value = '8';
  rt.store.set('hg_dl_threads', '8');
  els.dlSaveSubdir.value = 'my-shows';
  els.dlMerge.checked = true;
  rt.setPost(() => Promise.resolve({}));
  rt.ctx.submitDownload();
  await flush();
  const bodyCustom = plain(rt.calls.post[rt.calls.post.length - 1])[1];
  assert.equal(bodyCustom.threads, 8, '提交所选 8 线程');
  assert.equal(bodyCustom.subdir, 'my-shows', '提交自定义保存位置');
  assert.equal(rt.store.get('hg_dl_threads'), '8', '提交后记住线程选择');
  rt.ctx.openDownloadModal();
  assert.equal(els.dlThreads.value, '8', '再次打开沿用记住的线程数');
  els.dlSaveSubdir.value = '   ';
  rt.ctx.submitDownload();
  await flush();
  const bodyBlank = plain(rt.calls.post[rt.calls.post.length - 1])[1];
  assert.equal(bodyBlank.threads, 8);
  assert.equal(Object.prototype.hasOwnProperty.call(bodyBlank, 'subdir'), false, '保存位置为空时不发送 subdir，由服务端沿用默认设置');
  // 线程档位现在为完整整数 1–8：5 是合法选择，应可提交并记住。
  rt.ctx.openDownloadModal();
  assert.equal(els.dlThreads.value, '8', '打开弹窗先回显已记住的 8 线程');
  els.dlThreads.value = '5';
  rt.store.set('hg_dl_threads', '5'); // 模拟真实页面的 change 监听把选择写入 localStorage
  rt.ctx.submitDownload();
  await flush();
  assert.equal(plain(rt.calls.post[rt.calls.post.length - 1])[1].threads, 5, '提交所选 5 线程');
  assert.equal(rt.store.get('hg_dl_threads'), '5', '提交后记住 5 线程');
  // 完整覆盖 3/6/7 等新增整数档位；非法值（9/0）回退到已记住的合法值。
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) {
    els.dlThreads.value = String(n);
    rt.store.set('hg_dl_threads', String(n)); // 模拟 change 监听
    rt.ctx.submitDownload();
    await flush();
    assert.equal(plain(rt.calls.post[rt.calls.post.length - 1])[1].threads, n, '提交所选 ' + n + ' 线程');
    assert.equal(rt.store.get('hg_dl_threads'), String(n), '提交后记住 ' + n + ' 线程');
    rt.ctx.openDownloadModal();
    assert.equal(els.dlThreads.value, String(n), '再次打开沿用 ' + n + ' 线程');
  }
  els.dlThreads.value = '9';
  rt.ctx.openDownloadModal();
  assert.equal(els.dlThreads.value, '8', '非法线程档位 9 回退已记住的合法值');
  els.dlThreads.value = '0';
  rt.ctx.openDownloadModal();
  assert.equal(els.dlThreads.value, '8', '非法线程档位 0 回退已记住的合法值');
  rt.ctx.openDownloadModal();
  els.dlThreads.value = '1';
  rt.store.set('hg_dl_threads', '1');
  rt.ctx.submitDownload();
  await flush();
  assert.equal(plain(rt.calls.post[rt.calls.post.length - 1])[1].threads, 1, '支持 1 线程（顺序下载）');
  // 没有浏览器偏好时用服务端保存的默认线程；两者都无则省略 threads 交后端默认。
  rt.store.delete('hg_dl_threads');
  rt.ctx.dlSettings = { dir: '/data', subdir: 'downloads', nfo: true, threads: 2 };
  rt.ctx.openDownloadModal();
  assert.equal(els.dlThreads.value, '2', '无浏览器偏好时弹窗回显服务端默认线程');
  rt.ctx.submitDownload();
  await flush();
  assert.equal(plain(rt.calls.post[rt.calls.post.length - 1])[1].threads, 2, '无浏览器偏好时提交服务端默认线程');
  // 浏览器偏好优先于服务端默认
  rt.store.set('hg_dl_threads', '8');
  rt.ctx.openDownloadModal();
  assert.equal(els.dlThreads.value, '8', '浏览器偏好优先于服务端默认');
  rt.ctx.submitDownload();
  await flush();
  assert.equal(plain(rt.calls.post[rt.calls.post.length - 1])[1].threads, 8, '浏览器偏好优先提交');
  rt.store.delete('hg_dl_threads');
  rt.ctx.dlSettings = null;
  rt.ctx.openDownloadModal();
  rt.ctx.submitDownload();
  await flush();
  assert.equal(Object.prototype.hasOwnProperty.call(plain(rt.calls.post[rt.calls.post.length - 1])[1], 'threads'), false, '无偏好且无设置时省略 threads');
  // 提交失败：恢复按钮、显示错误、弹窗保持打开、不提示成功
  d.builtin = true;
  rt.ctx.state.line = 1;
  rt.ctx.openDownloadModal();
  const toastBefore = rt.calls.toast.length;
  rt.setPost(() => Promise.reject(new Error('配额不足')));
  rt.ctx.submitDownload();
  assert.equal(els.btnDlOk.disabled, true);
  await flush();
  assert.equal(els.btnDlOk.disabled, false);
  assert.equal(els.dlMsg.textContent, '配额不足');
  assert.equal(els.downloadModal.classList.contains('hidden'), false);
  assert.equal(rt.calls.toast.length, toastBefore);
  // 当前线路无剧集：不打开弹窗并提示（先关掉上一次失败后仍开着的弹窗）
  rt.ctx.closeDownloadModal();
  d.lines[1].episodes = [];
  const postsBeforeEmpty = rt.calls.post.length;
  rt.ctx.openDownloadModal();
  assert.equal(els.downloadModal.classList.contains('hidden'), true, '无剧集时不得打开弹窗');
  assert.equal(rt.calls.post.length, postsBeforeEmpty);
  assert.ok(rt.calls.toast[rt.calls.toast.length - 1].includes('没有可下载的分集'));
});

await test('P7-FE-14 单集下载 quickDownloadEp：按当前线路取集（越界不提交）、busy 去重、成功/失败复位角标', async () => {
  const rt = dlModalRuntime();
  const d = JSON.parse(JSON.stringify(DL_DETAIL));
  rt.ctx.state.detail = d;
  const mkNode = () => { const n = rt.doc.createElement('button'); n.className = 'epdl'; return n; };
  // 当前线路 1（5 集）：epIdx=3 有效
  rt.ctx.state.line = 1;
  const node = mkNode();
  rt.ctx.quickDownloadEp(3, node);
  assert.equal(node.classList.contains('busy'), true);
  await flush();
  assert.equal(Object.prototype.hasOwnProperty.call(plain(rt.calls.post[0])[1], 'threads'), false, '既无浏览器偏好也无服务端设置时单集下载省略 threads');
  assert.deepEqual(plain(rt.calls.post[0]), ['/api/downloads', { source: 'src', id: 'd1', mode: 'episodes', episodes: [3], merge: false, quality: 'auto' }]);
  assert.equal(node.classList.contains('busy'), false);
  assert.equal(node.classList.contains('done'), true);
  assert.ok(rt.calls.toast[rt.calls.toast.length - 1].includes('已加入下载：B4'));
  // 当前线路 0（1 集）：epIdx=3 越界，不提交、不置 busy
  rt.ctx.state.line = 0;
  const node2 = mkNode();
  rt.ctx.quickDownloadEp(3, node2);
  await flush();
  assert.equal(rt.calls.post.length, 1);
  assert.equal(node2.classList.contains('busy'), false);
  // busy 中的按钮重复点击被忽略
  rt.ctx.state.line = 1;
  const node3 = mkNode(); node3.classList.add('busy');
  rt.ctx.quickDownloadEp(0, node3);
  assert.equal(rt.calls.post.length, 1);
  assert.equal(node3.classList.contains('busy'), true);
  // 失败：移除 busy，不置 done，提示服务端 message
  rt.setPost(() => Promise.reject(new Error('磁盘已满')));
  const node4 = mkNode();
  rt.ctx.quickDownloadEp(1, node4);
  assert.equal(node4.classList.contains('busy'), true);
  await flush();
  assert.equal(node4.classList.contains('busy'), false);
  assert.equal(node4.classList.contains('done'), false);
  assert.equal(rt.calls.toast[rt.calls.toast.length - 1], '下载失败：磁盘已满');
  // 剧集无 name：提示回退「第 N 集」；quality 用已记住的清晰度；非内置源不带 quality
  rt.setPost(() => Promise.resolve({}));
  rt.store.set('hg_dl_quality', '720p');
  delete d.lines[1].episodes[3].name;
  const node5 = mkNode();
  rt.ctx.quickDownloadEp(3, node5);
  await flush();
  assert.deepEqual(plain(rt.calls.post[rt.calls.post.length - 1]), ['/api/downloads', { source: 'src', id: 'd1', mode: 'episodes', episodes: [3], merge: false, quality: '720p' }]);
  assert.ok(rt.calls.toast[rt.calls.toast.length - 1].includes('已加入下载：第 4 集'));
  // 单集下载（内置源）带浏览器记住的线程数（#dlThreads change 写入 localStorage）
  rt.store.set('hg_dl_threads', '2');
  const node5b = mkNode();
  rt.ctx.quickDownloadEp(3, node5b);
  await flush();
  assert.deepEqual(plain(rt.calls.post[rt.calls.post.length - 1]), ['/api/downloads', { source: 'src', id: 'd1', mode: 'episodes', episodes: [3], merge: false, quality: '720p', threads: 2 }]);
  // 浏览器无偏好时用服务端保存的默认线程
  rt.store.delete('hg_dl_threads');
  rt.ctx.dlSettings = { dir: '/data', subdir: 'downloads', nfo: true, threads: 8 };
  const node5c = mkNode();
  rt.ctx.quickDownloadEp(3, node5c);
  await flush();
  assert.deepEqual(plain(rt.calls.post[rt.calls.post.length - 1]), ['/api/downloads', { source: 'src', id: 'd1', mode: 'episodes', episodes: [3], merge: false, quality: '720p', threads: 8 }]);
  // 浏览器偏好优先于服务端默认
  rt.store.set('hg_dl_threads', '2');
  const node5d = mkNode();
  rt.ctx.quickDownloadEp(3, node5d);
  await flush();
  assert.equal(plain(rt.calls.post[rt.calls.post.length - 1])[1].threads, 2, '浏览器偏好优先');
  rt.store.delete('hg_dl_threads');
  rt.ctx.dlSettings = null;
  d.builtin = false;
  const node6 = mkNode();
  rt.ctx.quickDownloadEp(0, node6);
  await flush();
  assert.deepEqual(plain(rt.calls.post[rt.calls.post.length - 1]), ['/api/downloads', { source: 'src', id: 'd1', mode: 'episodes', episodes: [0], merge: false }]);
  // 没有详情：直接返回
  rt.ctx.state.detail = null;
  const before = rt.calls.post.length;
  rt.ctx.quickDownloadEp(0, mkNode());
  assert.equal(rt.calls.post.length, before);
});

// =====================================================================
// P7-FE-15 离开设置页停止 OTA 轮询
// =====================================================================
function otaRuntime() {
  const clock = makeClock();
  const els = {}; for (const id of ['main', 'detail', 'settings']) els[id] = { classList: makeClassList('') };
  const calls = { loads: 0, hints: 0 };
  const ctx = makeCtx({
    state: { mode: 'home', ota: { timer: null, status: null } },
    $: (id) => els[id] || null,
    setInterval: clock.setInterval, clearInterval: clock.clearInterval,
    renderOtaHint: () => { calls.hints++; },
    loadOtaStatus: () => { calls.loads++; },
  });
  run(ctx, slice(APP, '  function setView(view) {', '  // ---- 系统设置 / 轻量热更新 ----'), 'setView');
  run(ctx, slice(APP, '  function startOtaPoll() {', '  function openSettings() {'), 'otaPoll');
  return { ctx, clock, els, calls };
}

await test('P7-FE-15 离开设置页停止 OTA 轮询：setView 到任何非 settings 视图都会 clearInterval；停留在 settings 不清', () => {
  const rt = otaRuntime();
  rt.ctx.setView('settings');
  assert.equal(rt.ctx.state.mode, 'settings');
  assert.equal(rt.els.settings.classList.contains('hidden'), false);
  assert.equal(rt.els.main.classList.contains('hidden'), true);
  assert.equal(rt.els.detail.classList.contains('hidden'), true);
  assert.equal(rt.ctx.state.ota.timer, null);
  // 模拟 openSettings 末尾 startOtaPoll
  rt.ctx.startOtaPoll();
  const timer = rt.ctx.state.ota.timer;
  assert.ok(timer);
  assert.equal(rt.clock.pending(), 1);
  // 再次 setView('settings') 不清轮询
  rt.ctx.setView('settings');
  assert.equal(rt.ctx.state.ota.timer, timer);
  assert.equal(rt.clock.pending(), 1);
  // 后台有进行中任务：轮询会触发 loadOtaStatus
  rt.ctx.state.ota.status = { job: { phase: 'running' } };
  rt.clock.advance(2000);
  assert.equal(rt.calls.loads, 1);
  // 离开到 home：立即停表
  rt.ctx.setView('home');
  assert.equal(rt.ctx.state.mode, 'home');
  assert.equal(rt.ctx.state.ota.timer, null);
  assert.equal(rt.clock.pending(), 0, '离开设置页必须清掉 OTA 轮询定时器');
  assert.equal(rt.els.main.classList.contains('hidden'), false);
  assert.equal(rt.els.detail.classList.contains('hidden'), true);
  assert.equal(rt.els.settings.classList.contains('hidden'), true);
  rt.clock.advance(60000);
  assert.equal(rt.calls.loads, 1, '离开设置页后不得再轮询 OTA 状态');
  // 从 settings 直接去 detail（非 closeSettings 路径）也要停
  rt.ctx.setView('settings');
  rt.ctx.startOtaPoll();
  assert.equal(rt.clock.pending(), 1);
  rt.ctx.setView('detail');
  assert.equal(rt.ctx.state.ota.timer, null);
  assert.equal(rt.clock.pending(), 0);
  assert.equal(rt.els.detail.classList.contains('hidden'), false);
  assert.equal(rt.els.main.classList.contains('hidden'), true);
  rt.clock.advance(60000);
  assert.equal(rt.calls.loads, 1);
  // 轮询回调自身也有 mode 守卫：非 settings 视图即使误启定时器也不发请求
  rt.ctx.startOtaPoll();
  rt.clock.advance(10000);
  assert.equal(rt.calls.loads, 1);
  rt.ctx.stopOtaPoll();
  rt.ctx.stopOtaPoll();
  assert.equal(rt.clock.pending(), 0);
});

// =====================================================================
// P7-FE-16 / 17 / 18 HLS 定时器
// =====================================================================
function hlsRuntime() {
  const clock = makeClock();
  const calls = { toast: [], updateQualityBtn: 0, updateResBadge: 0, showPlayerError: [], prefetchNext: 0, fallbackToProxy: 0, autoFallbackOnce: 0, closeQualityMenu: 0 };
  const video = { src: '' };
  const ctx = makeCtx({
    state: { hls: null, hlsMode: false, hlsLive: false, rate: 1, quality: -1, qualityKey: '', switching: false, qualityOptions: [], levels: [], busyRetries: 0, playKind: 'native', pendingSeek: 0, directFallback: null, hevcFallback: false, mode: 'player' },
    $: (id) => (id === 'video' ? video : null),
    window: {},
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, setInterval: clock.setInterval, clearInterval: clock.clearInterval,
    toast: (m) => calls.toast.push(m),
    closeQualityMenu: () => { calls.closeQualityMenu++; },
    qualityGate: () => ({ dead: false }),
    switchNativeQuality: () => { throw new Error('本用例不应走直链换源'); },
    updateQualityBtn: () => { calls.updateQualityBtn++; },
    updateResBadge: () => { calls.updateResBadge++; },
    currentResolutionLabel: () => '',
    hlsBufferConfig: () => ({}),
    levelLabel: (lv) => (lv.height || 0) + 'P',
    prefetchNext: () => { calls.prefetchNext++; },
    fallbackToProxy: () => { calls.fallbackToProxy++; return false; },
    autoFallbackOnce: () => { calls.autoFallbackOnce++; return false; },
    showPlayerError: (m) => calls.showPlayerError.push(m),
  });
  class FakeHls {
    constructor(cfg) { this.cfg = cfg; this.handlers = {}; this.levels = []; this.currentLevel = -1; this.url = ''; this.destroyed = false; this.startLoadCalls = 0; this.attached = null; FakeHls.instances.push(this); }
    on(ev, fn) { (this.handlers[ev] = this.handlers[ev] || []).push(fn); }
    emit(ev, data) { (this.handlers[ev] || []).slice().forEach((fn) => fn(ev, data)); }
    loadSource(u) { this.url = u; }
    attachMedia(v) { this.attached = v; }
    startLoad() { this.startLoadCalls++; }
    recoverMediaError() {}
    destroy() { this.destroyed = true; }
  }
  FakeHls.instances = [];
  FakeHls.isSupported = () => true;
  FakeHls.Events = { MANIFEST_PARSED: 'hlsManifestParsed', LEVEL_SWITCHED: 'hlsLevelSwitched', LEVEL_LOADED: 'hlsLevelLoaded', LEVEL_UPDATED: 'hlsLevelUpdated', ERROR: 'hlsError' };
  FakeHls.ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' };
  ctx.window.Hls = FakeHls;
  run(ctx, slice(APP, '  // 换档兜底定时器（HLS 多码率 level 切换', '  // ---- 播放错误提示、加载超时与一键切源 ----'), 'hlsTimers');
  run(ctx, slice(APP, '  function selectQuality(o) {', '  // 兼容旧调试钩子：无多档时提示，有 HLS 多档时在档位间循环。'), 'selectQuality');
  run(ctx, slice(APP, '  function attachHls(url) {', '  function openPlayer(url, type, startAt, auto, qualityInfo, playMeta) {'), 'attachHls');
  return { ctx, clock, calls, video, FakeHls };
}

await test('P7-FE-16 HLS 换档兜底定时器：LEVEL_SWITCHED 提前到达会清定时器；重复换档只保留最新一个，旧定时器不会清掉新一轮 switching', () => {
  const rt = hlsRuntime();
  rt.ctx.attachHls('/api/hls/a.m3u8');
  const hls = rt.ctx.state.hls;
  assert.ok(hls, 'attachHls 应创建并登记 hls 实例');
  assert.equal(hls.url, '/api/hls/a.m3u8');
  assert.equal(hls.attached, rt.video);
  assert.equal(rt.ctx.state.hlsMode, true);
  assert.equal(rt.clock.pending(), 0);
  // MANIFEST_PARSED 前只有单档：selectQuality 不登记定时器
  rt.ctx.selectQuality({ label: '720P', levelIndex: 0 });
  assert.equal(rt.ctx.state.switching, false);
  assert.equal(rt.clock.pending(), 0);
  // 多码率清单到达
  hls.levels = [{ height: 720, bitrate: 1000 }, { height: 1080, bitrate: 2000 }];
  hls.emit(rt.FakeHls.Events.MANIFEST_PARSED);
  assert.deepEqual(plain(rt.ctx.state.qualityOptions.map((o) => o.levelIndex)), [-1, 0, 1]);
  assert.equal(hls.currentLevel, -1);
  // 切 720P：1.5s 兜底
  rt.ctx.selectQuality({ label: '720P', levelIndex: 0 });
  assert.equal(hls.currentLevel, 0);
  assert.equal(rt.ctx.state.quality, 0);
  assert.equal(rt.ctx.state.switching, true);
  assert.equal(rt.clock.pending(), 1);
  rt.clock.advance(1499);
  assert.equal(rt.ctx.state.switching, true, '1.5s 未到不应提前清 switching');
  rt.clock.advance(1);
  assert.equal(rt.ctx.state.switching, false, '兜底定时器到点应清 switching');
  assert.equal(rt.clock.pending(), 0);
  // 重复点同档：不进入 switching
  rt.ctx.selectQuality({ label: '720P', levelIndex: 0 });
  assert.equal(rt.ctx.state.switching, false);
  assert.equal(rt.clock.pending(), 0);
  assert.ok(rt.calls.toast[rt.calls.toast.length - 1].includes('已是 720P'));
  // 切 1080P 后 LEVEL_SWITCHED 立即到达：清定时器
  rt.ctx.selectQuality({ label: '1080P', levelIndex: 1 });
  assert.equal(rt.ctx.state.switching, true);
  assert.equal(rt.clock.pending(), 1);
  const beforeBtn = rt.calls.updateQualityBtn;
  const beforeBadge = rt.calls.updateResBadge;
  hls.emit(rt.FakeHls.Events.LEVEL_SWITCHED);
  assert.equal(rt.ctx.state.switching, false);
  assert.equal(rt.clock.pending(), 0, 'LEVEL_SWITCHED 应清掉兜底定时器');
  assert.ok(rt.calls.updateQualityBtn > beforeBtn);
  assert.ok(rt.calls.updateResBadge > beforeBadge);
  rt.clock.advance(5000);
  assert.equal(rt.calls.updateQualityBtn, beforeBtn + 1, '被清掉的旧定时器不应再触发 updateQualityBtn');
  // 连续换档：第一次的定时器必须被清掉，不能在 1.5s 时清掉第二次的 switching
  rt.ctx.selectQuality({ label: '720P', levelIndex: 0 });
  assert.equal(rt.ctx.state.switching, true);
  assert.equal(rt.clock.pending(), 1);
  rt.clock.advance(1000);
  rt.ctx.selectQuality({ label: '1080P', levelIndex: 1 });
  assert.equal(rt.clock.pending(), 1, '同一时刻只应存在一个换档兜底定时器');
  rt.clock.advance(500);
  assert.equal(rt.ctx.state.switching, true, '旧定时器不得清掉新一轮 switching');
  rt.clock.advance(999);
  assert.equal(rt.ctx.state.switching, true);
  rt.clock.advance(1);
  assert.equal(rt.ctx.state.switching, false);
  assert.equal(rt.clock.pending(), 0);
});

await test('P7-FE-17 destroyHls（关播放器/换源）：同时清掉换档兜底与排队重试定时器，旧会话定时器不会影响新会话', () => {
  const rt = hlsRuntime();
  rt.ctx.attachHls('/api/hls/old.m3u8');
  const oldHls = rt.ctx.state.hls;
  rt.ctx.state.qualityOptions = [{ label: '自动', levelIndex: -1 }, { label: '720P', levelIndex: 0 }];
  rt.ctx.selectQuality({ label: '720P', levelIndex: 0 });
  assert.equal(rt.ctx.state.switching, true);
  assert.equal(rt.clock.pending(), 1);
  rt.ctx.destroyHls();
  assert.equal(rt.ctx.state.hls, null);
  assert.equal(oldHls.destroyed, true);
  assert.equal(rt.clock.pending(), 0, 'destroyHls 应同时清掉换档兜底定时器');
  // 旧定时器确实已被清除：即使新会话处于 switching，也不会被旧兜底提前清掉
  rt.ctx.state.switching = true;
  rt.clock.advance(10000);
  assert.equal(rt.ctx.state.switching, true);
  // 新会话正常重新登记
  rt.ctx.attachHls('/api/hls/new.m3u8');
  const newHls = rt.ctx.state.hls;
  assert.notEqual(newHls, oldHls);
  newHls.currentLevel = -1;
  rt.ctx.selectQuality({ label: '720P', levelIndex: 0 });
  assert.equal(rt.clock.pending(), 1);
  rt.clock.advance(1500);
  assert.equal(rt.ctx.state.switching, false);
  // destroyHls 幂等：hls 已为 null 时不抛错
  rt.ctx.destroyHls();
  rt.ctx.destroyHls();
  assert.equal(rt.clock.pending(), 0);
});

await test('P7-FE-18 HLS 转码排队 503/429 重试：2s 定时器登记、重复错误合并、destroy 清理、实例校验、6 次上限', () => {
  const rt = hlsRuntime();
  rt.ctx.attachHls('/api/hls/a.m3u8');
  const hls = rt.ctx.state.hls;
  const E = rt.FakeHls.Events;
  const busy = (code) => hls.emit(E.ERROR, { fatal: true, type: 'networkError', response: { code }, details: 'fragLoadError' });
  busy(503);
  assert.equal(rt.ctx.state.busyRetries, 1);
  assert.equal(rt.clock.pending(), 1);
  rt.clock.advance(1999);
  assert.equal(hls.startLoadCalls, 0);
  rt.clock.advance(1);
  assert.equal(hls.startLoadCalls, 1);
  assert.equal(rt.clock.pending(), 0);
  // 重复错误合并为最新一个定时器
  busy(429);
  busy(503);
  assert.equal(rt.ctx.state.busyRetries, 3);
  assert.equal(rt.clock.pending(), 1);
  rt.clock.advance(1999);
  assert.equal(hls.startLoadCalls, 1);
  rt.clock.advance(1);
  assert.equal(hls.startLoadCalls, 2);
  // destroyHls 清掉在途重试
  busy(503);
  assert.equal(rt.ctx.state.busyRetries, 4);
  assert.equal(rt.clock.pending(), 1);
  rt.ctx.destroyHls();
  assert.equal(rt.clock.pending(), 0);
  rt.clock.advance(10000);
  assert.equal(hls.startLoadCalls, 2, '已销毁实例不应再收到 startLoad');
  // 新实例独立计时
  rt.ctx.attachHls('/api/hls/b.m3u8');
  const hls2 = rt.ctx.state.hls;
  assert.equal(rt.ctx.state.busyRetries, 4, 'attachHls 本身不重置 busyRetries，由 MANIFEST_PARSED 重置');
  hls2.emit(E.ERROR, { fatal: true, type: 'networkError', response: { code: 503 }, details: 'x' });
  assert.equal(rt.ctx.state.busyRetries, 5);
  assert.equal(rt.clock.pending(), 1);
  rt.clock.advance(2000);
  assert.equal(hls2.startLoadCalls, 1);
  // 实例校验：定时器到点时 state.hls 已不是登记时的实例 → 不调用旧实例
  hls2.emit(E.ERROR, { fatal: true, type: 'networkError', response: { code: 503 }, details: 'x' });
  assert.equal(rt.ctx.state.busyRetries, 6);
  assert.equal(rt.clock.pending(), 1);
  rt.ctx.state.hls = hls; // 模拟未经 destroyHls 的实例替换
  rt.clock.advance(2000);
  assert.equal(hls2.startLoadCalls, 1, '实例已不是当前实例时不得再 startLoad');
  rt.ctx.state.hls = hls2;
  // 6 次上限：busyRetries 已达到 6 后不再排队重试，走降档/报错
  const loadsBefore = hls2.startLoadCalls;
  hls2.emit(E.ERROR, { fatal: true, type: 'networkError', response: { code: 503 }, details: 'x' });
  assert.equal(rt.ctx.state.busyRetries, 6);
  assert.equal(rt.clock.pending(), 0, '达到上限后不应再登记重试定时器');
  rt.clock.advance(10000);
  assert.equal(hls2.startLoadCalls, loadsBefore);
  assert.equal(rt.calls.showPlayerError.length, 1);
  assert.ok(rt.calls.showPlayerError[0].includes('HLS 流播放失败'));
  assert.ok(rt.calls.toast[rt.calls.toast.length - 1].includes('转码线路播放失败'));
});

await test('P7-FE-19 HLS：MANIFEST_PARSED 重置 busyRetries；非排队致命错误不登记重试定时器；非致命错误忽略', () => {
  const rt = hlsRuntime();
  rt.ctx.attachHls('/api/hls/a.m3u8');
  const hls = rt.ctx.state.hls; const E = rt.FakeHls.Events;
  rt.ctx.state.busyRetries = 3;
  hls.levels = [{ height: 540, bitrate: 800 }];
  hls.emit(E.MANIFEST_PARSED);
  assert.equal(rt.ctx.state.busyRetries, 0);
  assert.equal(rt.ctx.state.qualityOptions.length, 0, '单码率不提供多档选项');
  hls.emit(E.ERROR, { fatal: true, type: 'networkError', response: { code: 500 }, details: 'manifestLoadError' });
  assert.equal(rt.clock.pending(), 0);
  assert.equal(rt.ctx.state.busyRetries, 0);
  assert.equal(rt.calls.showPlayerError.length, 1);
  hls.emit(E.ERROR, { fatal: false, type: 'networkError', response: { code: 503 }, details: 'x' });
  assert.equal(rt.ctx.state.busyRetries, 0);
  assert.equal(rt.clock.pending(), 0);
  assert.equal(rt.calls.showPlayerError.length, 1);
});

// =====================================================================
// P7-FE-20 / 21 Service Worker 正向白名单
// =====================================================================
function makeRes(body, opts) { return Object.assign({ status: 200, type: 'basic', ok: true, body, clone() { return makeRes(body, opts); } }, opts || {}); }
function swReq(url, opts) {
  const o = opts || {};
  const hdr = new Set((o.headers || []).map((h) => String(h).toLowerCase()));
  return { url, method: o.method || 'GET', mode: o.mode || 'cors', headers: { has: (h) => hdr.has(String(h).toLowerCase()) } };
}
function makeSwEnv(handler) {
  const listeners = {};
  const store = new Map();
  const stats = { fetched: [], puts: [], deleted: [], claims: 0, skipped: 0, opened: [] };
  const keyOf = (x) => (typeof x === 'string' ? x : x.url);
  let currentHandler = handler || null;
  async function doFetch(req) {
    const url = typeof req === 'string' ? req : req.url;
    stats.fetched.push(url);
    if (currentHandler) return currentHandler(url, req);
    return makeRes('net:' + url);
  }
  const cache = {
    async put(req, res) { const k = keyOf(req); store.set(k, res); stats.puts.push(k); },
    async match(req) { return store.get(keyOf(req)); },
    async add(url) { const res = await doFetch({ url: String(url), method: 'GET', mode: 'cors' }); if (!res || res.status !== 200) throw new Error('add failed'); store.set(keyOf(String(url)), res); },
  };
  const caches = {
    async open(name) { stats.opened.push(name); return cache; },
    async keys() { return ['hg-static-v1', 'hg-static-v2', 'other-app-cache']; },
    async delete(k) { stats.deleted.push(k); return true; },
    async match() { return undefined; },
  };
  const self = {
    location: { origin: 'https://hg.test' },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    skipWaiting() { stats.skipped++; return Promise.resolve(); },
    clients: { claim() { stats.claims++; return Promise.resolve(); } },
  };
  const ctx = makeCtx({ self, caches, fetch: doFetch, URL });
  run(ctx, SW, 'sw.js');
  const dispatch = (type, event) => { for (const fn of listeners[type] || []) fn(event); };
  function fireFetch(request) {
    let responded = null; const waits = [];
    dispatch('fetch', { request, respondWith(p) { responded = p; }, waitUntil(p) { waits.push(p); } });
    return { responded, waits };
  }
  return { listeners, store, stats, dispatch, fireFetch, setHandler(h) { currentHandler = h; } };
}

await test('P7-FE-20 SW 安装/激活：预缓存 8 个已知静态资源并 skipWaiting；激活只清旧 hg-static-* 目录并 claim', async () => {
  const env = makeSwEnv();
  let waits = [];
  env.dispatch('install', { waitUntil(p) { waits.push(p); } });
  await Promise.all(waits);
  assert.equal(env.stats.skipped, 1);
  for (const p of ['/', '/index.html', '/style.css', '/app.js', '/vendor/hls.light.min.js', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png']) {
    assert.ok(env.store.has(p), '预缓存缺少 ' + p);
  }
  waits = [];
  env.dispatch('activate', { waitUntil(p) { waits.push(p); } });
  await Promise.all(waits);
  assert.deepEqual(env.stats.deleted, ['hg-static-v1']);
  assert.equal(env.stats.claims, 1);
});

await test('P7-FE-21 SW 正向白名单：非静态的同源 GET（/api、/health、下载/导出/更新包/未知路径等）一律不拦截、不缓存', () => {
  const env = makeSwEnv();
  const cases = [
    'https://hg.test/api/downloads/t1/file',
    'https://hg.test/api/me/export',
    'https://hg.test/api',
    'https://hg.test/health',
    'https://hg.test/healthz',
    'https://hg.test/downloads/secret.zip',
    'https://hg.test/updates/app-v0.21.0.tar',
    'https://hg.test/exports/user-data.json',
    'https://hg.test/unknown.json',
    'https://hg.test/style.css.map',
    'https://hg.test/private/index.html',
    'https://hg.test/icons-evil/icon-192.png',
    'https://hg.test/icons/../api/me/secret',
    'https://hg.test/app.js/extra',
  ];
  for (const url of cases) {
    const r = env.fireFetch(swReq(url));
    assert.equal(r.responded, null, '不应拦截：' + url);
  }
  assert.equal(env.store.size, 0);
  assert.equal(env.stats.puts.length, 0);
  assert.equal(env.stats.fetched.length, 0, 'SW 不应替这些请求发起 fetch');
});

await test('P7-FE-22 SW 静态资源：白名单内 GET 网络优先并写缓存；带 Range 的请求、非 GET、跨域请求都不接管', async () => {
  const env = makeSwEnv();
  for (const url of ['https://hg.test/app.js', 'https://hg.test/style.css', 'https://hg.test/vendor/hls.light.min.js', 'https://hg.test/manifest.webmanifest', 'https://hg.test/icons/icon-192.png', 'https://hg.test/icons/extra-icon.png']) {
    const r = env.fireFetch(swReq(url));
    assert.ok(r.responded, '应拦截静态资源：' + url);
    const res = await r.responded;
    assert.equal(res.status, 200);
    await Promise.all(r.waits);
    assert.ok(env.store.has(url), '应写入缓存：' + url);
    assert.equal(env.store.get(url).body, 'net:' + url);
  }
  const before = env.stats.puts.length;
  for (const url of ['https://hg.test/app.js', 'https://hg.test/icons/icon-192.png']) {
    const r = env.fireFetch(swReq(url, { headers: ['range'] }));
    assert.equal(r.responded, null, 'Range 请求不应被 SW 缓存管线接管：' + url);
  }
  for (const m of ['POST', 'PUT', 'DELETE', 'HEAD']) {
    assert.equal(env.fireFetch(swReq('https://hg.test/app.js', { method: m })).responded, null, m + ' 不应被接管');
  }
  for (const u of ['https://cdn.example/app.js', 'https://hg.test.evil.example/app.js', 'http://hg.test/app.js']) {
    assert.equal(env.fireFetch(swReq(u)).responded, null, '跨域/跨协议不应被接管：' + u);
  }
  assert.equal(env.stats.puts.length, before);
  assert.equal(env.store.size, before);
});

await test('P7-FE-23 SW 导航：只有首页导航被接管并统一缓存为 /index.html；直接打开其它路径的导航不接管、不污染 /index.html 缓存', async () => {
  const env = makeSwEnv();
  let r = env.fireFetch(swReq('https://hg.test/', { mode: 'navigate' }));
  assert.ok(r.responded);
  await r.responded; await Promise.all(r.waits);
  assert.ok(env.store.has('/index.html'));
  assert.equal(env.store.get('/index.html').body, 'net:https://hg.test/');
  assert.ok(!env.store.has('https://hg.test/'));
  env.setHandler((url) => makeRes('net2:' + url));
  r = env.fireFetch(swReq('https://hg.test/index.html?from=pwa', { mode: 'navigate' }));
  await r.responded; await Promise.all(r.waits);
  assert.equal(env.store.get('/index.html').body, 'net2:https://hg.test/index.html?from=pwa');
  const putsBefore = env.stats.puts.slice();
  for (const u of ['https://hg.test/style.css', 'https://hg.test/some/route', 'https://hg.test/app.js', 'https://hg.test/health', 'https://hg.test/api/x']) {
    r = env.fireFetch(swReq(u, { mode: 'navigate' }));
    assert.equal(r.responded, null, '非首页导航不应被接管：' + u);
  }
  assert.deepEqual(env.stats.puts, putsBefore);
  assert.equal(env.store.get('/index.html').body, 'net2:https://hg.test/index.html?from=pwa', '/index.html 缓存不得被非首页响应覆盖');
});

await test('P7-FE-24 SW 离线与异常响应：离线时静态资源/首页回落缓存；无缓存时原样抛错；非 200 或非 basic 响应不写缓存', async () => {
  let online = true;
  const env = makeSwEnv((url) => { if (!online) throw new Error('offline'); return makeRes('net:' + url); });
  for (const rq of [swReq('https://hg.test/', { mode: 'navigate' }), swReq('https://hg.test/app.js'), swReq('https://hg.test/icons/icon-192.png')]) {
    const r = env.fireFetch(rq); await r.responded; await Promise.all(r.waits);
  }
  online = false;
  let r = env.fireFetch(swReq('https://hg.test/', { mode: 'navigate' }));
  let res = await r.responded;
  assert.equal(res.body, 'net:https://hg.test/');
  r = env.fireFetch(swReq('https://hg.test/app.js'));
  res = await r.responded;
  assert.equal(res.body, 'net:https://hg.test/app.js');
  r = env.fireFetch(swReq('https://hg.test/style.css'));
  await assert.rejects(r.responded, /offline/);
  r = env.fireFetch(swReq('https://hg.test/downloads/secret.zip'));
  assert.equal(r.responded, null);
  assert.equal(env.store.has('https://hg.test/downloads/secret.zip'), false);
  // 异常响应不入缓存
  const env2 = makeSwEnv((url) => {
    if (url.endsWith('/app.js')) return makeRes('err', { status: 500 });
    if (url.endsWith('/style.css')) return makeRes('opaque', { status: 200, type: 'opaque' });
    if (url.endsWith('/index.html')) return makeRes('partial', { status: 206, type: 'basic' });
    return makeRes('net:' + url);
  });
  for (const u of ['https://hg.test/app.js', 'https://hg.test/style.css', 'https://hg.test/index.html']) {
    const rr = env2.fireFetch(swReq(u)); const rrRes = await rr.responded; assert.ok(rrRes); await Promise.all(rr.waits);
  }
  assert.equal(env2.store.size, 0);
});

// =====================================================================
// P7-FE-25 源码/样式静态检查
// =====================================================================
await test('P7-FE-25 静态检查：sw.js 含正向白名单与 Range 放行；style.css 使用 .epcell 并列布局且下载按钮可聚焦可见、不再是 span 嵌套角标', () => {
  assert.ok(SW.includes('const STATIC_PATHS = new Set(['));
  assert.ok(SW.includes('function isStaticPath(pathname)'));
  assert.ok(SW.includes('if (!isStaticPath(url.pathname)) return;'));
  assert.ok(SW.includes("req.headers.has('range')"));
  assert.ok(SW.includes("if (url.pathname === '/' || url.pathname === '/index.html') {"));
  assert.ok(CSS.includes('.epcell{'));
  assert.ok(CSS.includes('.epcell .ep{'));
  assert.ok(CSS.includes('.epcell:focus-within .epdl'));
  assert.ok(CSS.includes('.epdl:focus-visible'));
  assert.ok(!CSS.includes('.ep:hover .epdl'));
  const epdlRule = CSS.slice(CSS.indexOf('.epdl{'), CSS.indexOf('.epdl{') + 400);
  assert.ok(epdlRule.includes('background:transparent'));
  assert.ok(epdlRule.includes('border:0'));
  // 渲染下载角标处不再创建 span[role=button]
  const renderEpsSrc = slice(APP, '  function renderEps(d, lineIdx) {', '  // recovering=true 表示这是假结束后的自动恢复');
  assert.ok(!renderEpsSrc.includes("createElement('span')"), '单集下载角标应改为原生 button');
  assert.ok(!renderEpsSrc.includes("setAttribute('role'"));
  assert.ok(renderEpsSrc.includes("createElement('div')") && renderEpsSrc.includes("className = 'epcell'"));
});

await test('P7-FE-26 下载设置响应乱序：只接受最后发出的设置 GET，保存期间旧 GET 与保存后的刷新不覆盖新值', async () => {
  const makeEl = () => ({ value: '', checked: false, textContent: '' });
  const els = { dlSubdir: makeEl(), dlNfo: makeEl(), dlNfoDir: makeEl(), dlDirResolved: makeEl(), dlDirHint: makeEl(), dlDefaultThreads: makeEl(), dlThreads: makeEl(), dlSaveSubdir: makeEl() };
  els.dlHint = makeEl(); els.downloadModal = { classList: makeClassList('hidden') };
  els.dlDefaultThreads.value = '4';
  els.dlSaveSubdir.dataset = {};
  const store = new Map([['hg_dl_threads', '2']]);
  els.dlThreads.value = '2';
  const doc = makeDoc();
  const pendingGets = []; const pendingPosts = []; const toasts = []; let refreshes = 0;
  const ctx = makeCtx({
    document: doc, $: (id) => els[id] || null,
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); }, removeItem: (k) => store.delete(k) },
    api: () => new Promise((resolve) => pendingGets.push(resolve)),
    postJson: (p, b) => new Promise((resolve) => pendingPosts.push({ p, b, resolve })),
    toast: (m) => toasts.push(m), refreshDownloads: () => { refreshes += 1; },
  });
  run(ctx, slice(APP, '  var dlSettings = null;', '  // 选集角标直接下这一集'), 'dlSettings');
  const first = ctx.loadDlSettings(); const second = ctx.loadDlSettings();
  assert.equal(pendingGets.length, 2);
  pendingGets[1]({ dir: '/data/new', subdir: 'new', nfo: false, nfoDir: '/data/media-library' }); await flush();
  assert.equal(els.dlSubdir.value, 'new'); assert.equal(els.dlNfo.checked, false); assert.equal(ctx.dlSettings.dir, '/data/new');
  pendingGets[0]({ dir: '/data/old', subdir: 'old', nfo: true, nfoDir: '/data/media-library' }); await Promise.all([first, second]); await flush();
  assert.equal(els.dlSubdir.value, 'new', '迟到的旧 GET 不得覆盖较新的输入框值');
  assert.equal(els.dlNfo.checked, false, '迟到的旧 GET 不得覆盖较新的复选框');
  assert.equal(ctx.dlSettings.dir, '/data/new');
  // 保存开始后令旧 GET 失效；响应回来前旧 GET 才到达，不能覆盖正在保存的新值。
  const staleInFlight = ctx.loadDlSettings();
  els.dlSubdir.value = 'saving'; els.dlNfo.checked = true;
  ctx.saveDlSettings(); assert.equal(pendingPosts.length, 1); assert.deepEqual(plain(pendingPosts[0].b), { subdir: 'saving', nfo: true, threads: 4 }, '保存设置始终包含当前默认线程数');
  pendingGets[2]({ dir: '/data/new', subdir: 'new', nfo: false }); await flush();
  await staleInFlight; await flush();
  assert.equal(els.dlSubdir.value, 'saving'); assert.equal(els.dlNfo.checked, true, '旧 GET 不得覆盖保存中的选择');
  pendingPosts[0].resolve({ dir: '/data/saving', subdir: 'saving', nfo: true, threads: 8, nfoDir: '/data/media-library' }); await flush();
  assert.equal(ctx.dlSettings.dir, '/data/saving'); assert.equal(els.dlNfo.checked, true); assert.equal(refreshes, 1);
  assert.equal(store.has('hg_dl_threads'), false, '保存默认线程后清除浏览器单次覆盖');
  assert.equal(els.dlDefaultThreads.value, '8', '保存响应更新默认线程选择');
  assert.equal(els.dlThreads.value, '8', '无浏览器覆盖时弹窗线程回显服务端默认');
  pendingGets[3]({ dir: '/data/saving', subdir: 'saving', nfo: true, threads: 8, nfoDir: '/data/media-library' }); await flush();
  assert.equal(els.dlSubdir.value, 'saving'); assert.ok(toasts.includes('下载设置已保存'));
  assert.equal(els.dlThreads.value, '8', '迟到的设置 GET 同样回显服务端默认线程');
  // 新会话直接点下载时，弹窗先显示占位提示；服务端设置返回后，若弹窗仍打开必须更新为实际保存目录。
  assert.equal(els.dlHint.textContent, '', '关闭的下载弹窗不被设置加载改写');
  els.downloadModal.classList.remove('hidden');
  ctx.state = { detail: {} }; ctx.currentLine = () => ({ episodes: [1, 2, 3, 4] });
  ctx.applyDlSettings({ dir: '/mnt/external/show', subdir: '/mnt/external/show', nfo: true, threads: 8 });
  assert.equal(els.dlHint.textContent, '共 4 集，下载在服务端后台进行，保存到 /mnt/external/show；关闭页面不影响进度。');
  els.downloadModal.classList.add('hidden');
  ctx.applyDlSettings({ dir: '/mnt/external/later', subdir: '/mnt/external/later', nfo: true, threads: 8 });
  assert.ok(els.dlHint.textContent.includes('/mnt/external/show') && !els.dlHint.textContent.includes('/mnt/external/later'), '关闭后迟到的设置不得改写弹窗提示');
});

await test('P7-FE-27 手动生成 NFO 忙碌反馈：立即禁用按钮并显示生成中，重复点击不再发请求，完成后恢复可操作', async () => {
  const rt = dlRuntime();
  rt.ctx.refreshDownloads = () => rt.ctx.renderDownloads([mkTask('t-done', 'done')]);
  let resolvePost = null;
  rt.setPost(() => new Promise((resolve) => { resolvePost = resolve; }));
  rt.ctx.renderDownloads([mkTask('t-done', 'done')]);
  const firstBtn = rt.box.querySelector('[data-dl-act="nfo"]'); assert.ok(firstBtn);
  assert.equal(firstBtn.disabled, undefined); assert.equal(firstBtn.getAttribute('aria-busy'), null);
  firstBtn.focus();
  rt.ctx.generateNfoForTask({ id: 't-done' });
  assert.equal(rt.calls.post.length, 1, '首次点击应发起请求');
  assert.equal(firstBtn.disabled, true, '请求期间按钮应禁用');
  assert.equal(firstBtn.getAttribute('aria-busy'), 'true');
  assert.equal(firstBtn.textContent, '生成中…');
  rt.ctx.generateNfoForTask({ id: 't-done' }); assert.equal(rt.calls.post.length, 1, '忙碌时重复调用不得叠加请求');
  resolvePost({}); await flush();
  const buttons = rt.box.querySelectorAll('[data-dl-act="nfo"]');
  assert.equal(buttons.length, 1); assert.ok(buttons[0] !== firstBtn, '完成后显式失效签名并重绘');
  assert.equal(buttons[0].disabled, undefined); assert.equal(buttons[0].getAttribute('aria-busy'), null);
  assert.equal(buttons[0].textContent, '生成 NFO'); assert.ok(rt.calls.toast.includes('媒体库 NFO 已更新'));
  // 失败同样恢复可操作并提示服务端错误。
  rt.setPost(() => Promise.reject(new Error('磁盘不足')));
  rt.ctx.generateNfoForTask({ id: 't-done' }); await flush();
  const afterFail = rt.box.querySelector('[data-dl-act="nfo"]'); assert.equal(afterFail.disabled, undefined);
  assert.ok(rt.calls.toast.includes('生成 NFO 失败：磁盘不足'));
});

await test('P7-FE-30 新下载任务卡：线程/保存位置展示、NFO 模式文案、同目录只显示一次、保留已选清晰度', () => {
  const rt = dlRuntime();
  const movie = mkTask('t-movie', 'done', {
    dir: '/data/my-shows/剧', subdir: 'my-shows', threads: 8,
    progress: { done: 2, total: 2, failed: 0, bytes: 9000, percent: 100 },
    merged: { status: 'done', bytes: 9000, duration: 12, file: '/api/downloads/t-movie/file/merged' },
    library: { status: 'done', dir: '/data/my-shows/剧', episodes: 2, mode: 'movie', file: '剧.mp4', error: '', at: 1 },
  });
  const episodes = mkTask('t-ep', 'done', {
    dir: '/data/downloads/剧B', subdir: 'downloads', threads: 1,
    library: { status: 'done', dir: '/data/downloads/剧B', episodes: 2, mode: 'episodes', error: '', at: 1 },
  });
  rt.ctx.renderDownloads([movie, episodes]);
  const mrow = rt.box.children[0];
  assert.ok(mrow.querySelector('.dlmeta').textContent.includes('8 线程'), '展示任务线程数');
  assert.equal(mrow.querySelectorAll('.dlpath').length, 1, 'library.dir 与任务 dir 相同时路径只显示一次');
  const nfoLine = mrow.querySelector('.dlmedialib').textContent;
  assert.ok(nfoLine.includes('全集长视频'), 'movie 模式文案为 全集长视频');
  assert.ok(nfoLine.includes('2 集') && nfoLine.includes('NFO/封面同目录'));
  assert.ok(nfoLine.includes('/data/my-shows/剧'));
  const erow = rt.box.children[1];
  assert.equal(erow.querySelectorAll('.dlpath').length, 1, 'episodes 模式同样只显示一次相同目录');
  assert.ok(erow.querySelector('.dlmedialib').textContent.includes('分集保留'), 'episodes 模式文案为 分集保留');
  assert.equal(erow.querySelector('.dlmeta').textContent.includes('线程'), false, '1 线程不显示线程标签');
});

await test('P7-FE-31 新下载前端静态检查：弹窗 DOM ids、默认选项、提交/单集下载请求字段与目录防重逻辑', () => {
  const html = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8');
  for (const id of ['dlSaveWrap', 'dlSaveSubdir', 'dlThreadsWrap', 'dlThreads', 'dlNfoDir', 'dlDirResolved', 'dlDirHint']) {
    assert.ok(html.includes('id="' + id + '"'), 'index.html 缺少弹窗元素 #' + id);
  }
  const optionsOf = (id) => {
    const start = html.indexOf('id="' + id + '"');
    assert.ok(start !== -1, 'index.html 缺少 #' + id);
    const end = html.indexOf('</select>', start);
    assert.ok(end > start, 'index.html #' + id + ' 应有 </select>');
    return [...html.slice(start, end).matchAll(/<option value="(\d+)"/g)].map((m) => m[1]);
  };
  assert.deepEqual(optionsOf('dlThreads'), ['1', '2', '3', '4', '5', '6', '7', '8'], '#dlThreads 应列出完整整数 1–8');
  assert.deepEqual(optionsOf('dlDefaultThreads'), ['1', '2', '3', '4', '5', '6', '7', '8'], '#dlDefaultThreads 应列出完整整数 1–8');
  for (const id of ['dlThreads', 'dlDefaultThreads']) {
    const sel = html.slice(html.indexOf('id="' + id + '"'), html.indexOf('</select>', html.indexOf('id="' + id + '"')));
    assert.ok(/<option value="4" selected>/.test(sel), '#' + id + ' 静态初始仍默认选中 4');
  }
  assert.ok(APP.includes("localStorage.setItem('hg_dl_threads'"), '前端记住线程选择');
  assert.ok(APP.includes("localStorage.setItem('hg_dl_threads', String(body.threads))"), 'submitDownload 提交后写入线程偏好');
  assert.ok(APP.includes('body.threads = dlThreadsChoice();') && APP.includes('body.subdir = chosenSubdir;'), '提交体带 threads/subdir');
  assert.ok(APP.includes('if (chosenSubdir) body.subdir = chosenSubdir;'), '仅非空 subdir 才提交');
  const quick = slice(APP, '  function quickDownloadEp(epIdx, node) {', '  function openDownloads() {');
  assert.ok(quick.includes('body.threads = dlThreadsChoice();'), 'quickDownloadEp 对内置源带 threads');
  assert.ok(quick.includes('if (d.builtin !== false)'), 'quickDownloadEp 仅内置源带 quality/threads');
  const render = slice(APP, '  function dlAction(text, cls, fn, act) {', '  function renderMediaList(boxId, items, kind) {');
  assert.ok(APP.includes("var m = { movie: '全集长视频', episodes: '分集保留' };"), 'NFO 模式文案已更新');
  assert.ok(render.includes('dlNfoModeText(lib.mode)'), '任务卡 NFO 状态使用模式文案');
  assert.ok(render.includes("if (t.dir && (!(lib.status === 'done' && lib.dir) || lib.dir !== t.dir))"), '相同目录只渲染一次');
  assert.ok(render.includes("if (Number(t.threads) > 1) parts.push(t.threads + ' 线程');"), '任务卡显示线程数');
});

const pass = results.filter((r) => r.ok).length;
const fail = results.length - pass;
console.log('SUMMARY total=' + results.length + ' pass=' + pass + ' fail=' + fail);
if (fail) process.exitCode = 1;
