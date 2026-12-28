#!/usr/bin/env node
// P2-13 / P3-1 / P3-2 前端专项回归：用 Node 内置 vm/assert 抽取 web/app.js 的真实函数区块，
// 在轻量 fake DOM / 计时器 / AbortController / fetch 环境里执行行为断言；不启动浏览器、无外部依赖、可重复运行。
// 用法：node server/tests/p2-frontend.mjs [repoRoot]；失败退出非零。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
const APP = path.join(ROOT, 'web', 'app.js');
const HTML = path.join(ROOT, 'web', 'index.html');
const SW = path.join(ROOT, 'web', 'sw.js');
const read = (p) => fs.readFileSync(p, 'utf8');
const flush = async (n = 8) => { for (let i = 0; i < n; i += 1) await Promise.resolve(); };

function between(text, start, end) {
  const a = text.indexOf(start);
  if (a < 0) throw new Error('抽取失败，找不到起点: ' + start);
  const b = text.indexOf(end, a + start.length);
  if (b < 0) throw new Error('抽取失败，找不到终点: ' + end);
  return text.slice(a, b);
}
function extractCheckVersion(app) {
  const start = app.indexOf('function checkVersionAndReload()');
  if (start < 0) throw new Error('找不到 checkVersionAndReload');
  const end = app.indexOf('function cur()', start);
  if (end < 0) throw new Error('找不到 checkVersionAndReload 结束边界');
  return app.slice(start, end);
}

function makeClassList(initial = '') {
  const set = new Set(String(initial).split(/\s+/).filter(Boolean));
  return {
    add(...c) { c.forEach((x) => set.add(x)); },
    remove(...c) { c.forEach((x) => set.delete(x)); },
    contains(c) { return set.has(c); },
    toggle(c, force) {
      if (force === undefined) { if (set.has(c)) { set.delete(c); return false; } set.add(c); return true; }
      if (force) set.add(c); else set.delete(c);
      return !!force;
    },
    toString() { return [...set].join(' '); },
  };
}

function makeEl(tag = 'div', classes = '') {
  const listeners = new Map();
  const attrs = new Map();
  const el = {
    tagName: String(tag).toUpperCase(), classList: makeClassList(classes), style: {}, dataset: {},
    textContent: '', value: '', disabled: false, parentNode: null, children: [], _src: '',
    paused: false,
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    removeAttribute(k) { attrs.delete(k); if (k === 'src') el._src = ''; },
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ fn, once: !!(opts === true || (opts && opts.once)) });
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type) || [];
      listeners.set(type, arr.filter((x) => x.fn !== fn));
    },
    dispatch(type, ev = {}) {
      const arr = (listeners.get(type) || []).slice();
      for (const l of arr) {
        if (l.once) el.removeEventListener(type, l.fn);
        l.fn.call(el, Object.assign({ type, target: el, preventDefault() {}, stopPropagation() {} }, ev));
      }
    },
    listenerCount(type) { return (listeners.get(type) || []).length; },
    appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = el; el.children.push(c); return c; },
    removeChild(c) { const i = el.children.indexOf(c); if (i >= 0) el.children.splice(i, 1); c.parentNode = null; return c; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    pause() { el.paused = true; el.pauseCalls = (el.pauseCalls || 0) + 1; },
    load() { el.loadCalls = (el.loadCalls || 0) + 1; },
  };
  Object.defineProperty(el, 'src', { get() { return el._src; }, set(v) { el._src = String(v); }, configurable: true });
  return el;
}

function makeClock(start = 1_000_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  function setTimeoutFn(fn, ms, ...args) {
    const id = nextId++;
    timers.set(id, { id, fn, args, at: now + Math.max(0, Number(ms) || 0) });
    return id;
  }
  function clearTimeoutFn(id) { timers.delete(id); }
  function advance(ms) {
    const end = now + Math.max(0, Number(ms) || 0);
    for (;;) {
      let pick = null;
      for (const [id, t] of timers) {
        if (t.at <= end && (!pick || t.at < pick.t.at || (t.at === pick.t.at && id < pick.id))) pick = { id, t };
      }
      if (!pick) break;
      timers.delete(pick.id);
      now = pick.t.at;
      pick.t.fn(...pick.t.args);
    }
    now = end;
  }
  return {
    setTimeout: setTimeoutFn, clearTimeout: clearTimeoutFn, advance,
    pending: () => timers.size, now: () => now,
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makePrefetchRuntime() {
  const app = read(APP);
  const code = between(app, '// ---- 下一集预取', 'function closePlayer()');
  const clock = makeClock();
  const videos = [];
  const body = makeEl('body');
  const document = {
    body,
    createElement(tag) {
      const el = makeEl(tag);
      if (String(tag).toLowerCase() === 'video') videos.push(el);
      return el;
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
  };
  const state = {
    viewSource: 'srcA',
    detail: { id: 'd1', lines: [
      { flag: 'fA', episodes: [{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }] },
      { flag: 'fB', episodes: [{ id: 'e1b' }, { id: 'e2b' }] },
    ] },
    line: 0, epIdx: 0, directMode: false, playToken: 7, rate: 1, playKind: 'native', qualityKey: 'auto',
  };
  const player = makeEl('div', 'player hidden');
  const calls = [];
  const fetchCalls = [];
  let apiImpl = () => Promise.resolve({ url: 'https://cdn.example/next.mp4', type: 'mp4', quality: { options: [] } });
  const ctx = {
    console, Date, Map, Promise, AbortController,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    state, document, navigator: { connection: null },
    $: (id) => (id === 'player' ? player : null),
    api: (p, body, o) => { calls.push({ path: p, body, opts: o }); return apiImpl(p, body, o); },
    authUrl: (u) => u,
    hevcSupported: () => false,
    fetch: (url, init) => { fetchCalls.push({ url, init }); return Promise.reject(new Error('unexpected fetch')); },
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx, { filename: 'web/app.js#prefetch' });
  return {
    ctx, state, player, body, videos, calls, fetchCalls, clock,
    setApi(fn) { apiImpl = fn; },
    setFetch(fn) { ctx.fetch = (url, init) => { fetchCalls.push({ url, init }); return fn(url, init); }; },
    visible() { player.classList.remove('hidden'); },
    showError() { player.classList.remove('hidden'); },
  };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ---------------- P2-13 预取 ----------------
test('P2-13 预取：/api/play 带 AbortSignal，stopPrefetch 取消在途并清 timer，迟到响应不缓存不预热', async () => {
  const rt = makePrefetchRuntime();
  rt.visible();
  const d = deferred();
  rt.setApi(() => d.promise);
  rt.ctx.prefetchNext({ duration: 100, currentTime: 95 });
  assert.equal(rt.calls.length, 1);
  assert.ok(rt.calls[0].opts && rt.calls[0].opts.signal, '预取请求必须带 signal');
  assert.equal(rt.calls[0].opts.signal.aborted, false);
  assert.ok(rt.clock.pending() >= 1, '预取应设置超时 timer');
  rt.ctx.stopPrefetch();
  assert.equal(rt.calls[0].opts.signal.aborted, true, 'stopPrefetch 必须 abort 在途取流');
  assert.equal(rt.clock.pending(), 0, 'stopPrefetch 后不应残留 timer');
  d.resolve({ url: 'https://cdn.example/late.mp4', type: 'mp4', quality: { options: [] } });
  await flush();
  assert.equal(rt.ctx.prefetchCache.size, 0, '停止后迟到响应不得写缓存');
  assert.equal(rt.videos.length, 0, '停止后迟到响应不得创建预热 video');
});

test('P2-13 预取：新一轮请求作废旧代次，旧响应迟到不覆盖新缓存/不启动旧预热；新响应正常缓存并预热', async () => {
  const rt = makePrefetchRuntime();
  rt.visible();
  const d1 = deferred(); const d2 = deferred();
  let n = 0;
  rt.setApi(() => { n += 1; return n === 1 ? d1.promise : d2.promise; });
  rt.state.epIdx = 0;
  rt.ctx.prefetchNext({ duration: 100, currentTime: 95 });
  const sig1 = rt.calls[0].opts.signal;
  rt.state.epIdx = 1; // 仍在同一集播到一半时换了上下文（切集/重试）
  rt.ctx.prefetchNext({ duration: 100, currentTime: 95 });
  assert.equal(rt.calls.length, 2);
  assert.equal(sig1.aborted, true, '新请求应 abort 旧请求');
  const sig2 = rt.calls[1].opts.signal;
  const keyOld = rt.ctx.episodePlayKey(0, 1);
  const keyNew = rt.ctx.episodePlayKey(0, 2);
  d2.resolve({ url: 'https://cdn.example/new.mp4', type: 'mp4', quality: { options: [] } });
  await flush();
  assert.equal(sig2.aborted, false);
  assert.equal(rt.ctx.prefetchCache.get(keyNew).url, 'https://cdn.example/new.mp4');
  assert.equal(rt.videos.length, 1);
  d1.resolve({ url: 'https://cdn.example/old.mp4', type: 'mp4', quality: { options: [] } });
  await flush();
  assert.equal(rt.ctx.prefetchCache.has(keyOld), false, '旧代次响应不得写缓存');
  assert.equal(rt.ctx.prefetchCache.get(keyNew).url, 'https://cdn.example/new.mp4', '新缓存不得被旧响应覆盖');
  assert.equal(rt.videos.length, 1, '旧响应不得创建旧预热节点');
  assert.equal(rt.ctx.readPrefetchedPlay(keyNew).url, 'https://cdn.example/new.mp4');
  rt.ctx.stopPrefetch();
});

test('P2-13 预取：响应回来时校验当前 source/id/line/epIdx/directMode/playToken/player，任一变化都丢弃', async () => {
  const mutations = [
    ['source', (rt) => { rt.state.viewSource = 'srcB'; }],
    ['detail.id', (rt) => { rt.state.detail.id = 'd2'; }],
    ['line', (rt) => { rt.state.line = 1; }],
    ['epIdx', (rt) => { rt.state.epIdx = 1; }],
    ['directMode', (rt) => { rt.state.directMode = true; }],
    ['playToken', (rt) => { rt.state.playToken += 1; }],
    ['player hidden', (rt) => { rt.player.classList.add('hidden'); }],
  ];
  for (const [label, mutate] of mutations) {
    const rt = makePrefetchRuntime();
    rt.visible();
    const d = deferred();
    rt.setApi(() => d.promise);
    rt.ctx.prefetchNext({ duration: 100, currentTime: 95 });
    mutate(rt);
    d.resolve({ url: 'https://cdn.example/stale.mp4', type: 'mp4', quality: { options: [] } });
    await flush();
    assert.equal(rt.ctx.prefetchCache.size, 0, label + ' 变化后的过期响应不得写缓存');
    assert.equal(rt.videos.length, 0, label + ' 变化后的过期响应不得预热');
    rt.ctx.stopPrefetch();
  }
  // 响应缺少 url 也不缓存
  const rt = makePrefetchRuntime();
  rt.visible();
  rt.setApi(() => Promise.resolve({ type: 'mp4' }));
  rt.ctx.prefetchNext({});
  await flush();
  assert.equal(rt.ctx.prefetchCache.size, 0, '无 url 的响应不得写缓存');
});

test('P2-13 预取：超时 abort 在途请求并作废代次，迟到响应忽略；超时后下一轮仍可正常发起', async () => {
  const rt = makePrefetchRuntime();
  rt.visible();
  const d = deferred();
  let n = 0;
  rt.setApi(() => { n += 1; return n === 1 ? d.promise : Promise.resolve({ url: 'https://cdn.example/retry.mp4', type: 'mp4', quality: { options: [] } }); });
  rt.ctx.prefetchNext({ duration: 100, currentTime: 95 });
  const sig = rt.calls[0].opts.signal;
  rt.clock.advance(11999);
  assert.equal(sig.aborted, false, '未到 12s 不应提前超时');
  rt.clock.advance(1);
  assert.equal(sig.aborted, true, '12s 超时应 abort 请求');
  assert.equal(rt.clock.pending(), 0, '超时后应清掉自己的 timer');
  d.resolve({ url: 'https://cdn.example/late-after-timeout.mp4', type: 'mp4', quality: { options: [] } });
  await flush();
  assert.equal(rt.ctx.prefetchCache.size, 0, '超时后的迟到响应不得写缓存');
  assert.equal(rt.videos.length, 0);
  rt.ctx.prefetchNext({ duration: 100, currentTime: 95 });
  await flush();
  assert.equal(rt.ctx.prefetchCache.size, 1, '超时作废旧代次后新请求应可正常缓存');
  rt.ctx.stopPrefetch();
});

test('P2-13 预取：HLS 延迟预热仅在上下文仍属本代时启动；播放器关闭/停止不遗留 timer/video', async () => {
  const rt = makePrefetchRuntime();
  rt.visible();
  rt.state.playKind = 'native';
  rt.state.rate = 2;
  let manifest = deferred();
  rt.setFetch(() => manifest.promise);
  rt.setApi(() => Promise.resolve({ url: 'https://cdn.example/master.m3u8', type: 'hls', quality: { options: [] } }));
  // remain=30 媒体秒，warmLead=6，delay=(30-6)/2*1000=12000ms
  rt.ctx.prefetchNext({ duration: 100, currentTime: 70 });
  await flush();
  assert.equal(rt.ctx.prefetchCache.size, 1);
  assert.equal(rt.fetchCalls.length, 0, '高倍速原生 HLS 应延迟预热');
  // 同剧同集同源重播：playToken 变化，但 episodePlayKey 的下一集 key 不变；旧预热不得启动
  rt.state.playToken += 1;
  rt.clock.advance(12000);
  await flush();
  assert.equal(rt.fetchCalls.length, 0, 'playToken 变化后过期延迟预热不得发起 fetch');
  rt.ctx.stopPrefetch();
  assert.equal(rt.clock.pending(), 0);

  // 上下文仍有效时延迟到点会预热；stopPrefetch 后 HLS fetch 被 abort，后续分片不请求
  const rt2 = makePrefetchRuntime();
  rt2.visible();
  rt2.state.playKind = 'native'; rt2.state.rate = 2;
  const manifest2 = deferred();
  rt2.setFetch(() => manifest2.promise);
  rt2.setApi(() => Promise.resolve({ url: 'https://cdn.example/master.m3u8', type: 'hls', quality: { options: [] } }));
  rt2.ctx.prefetchNext({ duration: 100, currentTime: 70 });
  await flush();
  rt2.clock.advance(12000);
  assert.equal(rt2.fetchCalls.length, 1, '仍在原上下文时延迟到点应发清单请求');
  const sig = rt2.fetchCalls[0].init && rt2.fetchCalls[0].init.signal;
  assert.ok(sig, 'HLS 预热 fetch 应带 signal');
  rt2.ctx.stopPrefetch();
  assert.equal(sig.aborted, true, 'stopPrefetch 应 abort HLS 预热');
  assert.equal(rt2.clock.pending(), 0, 'stopPrefetch 应清掉预热超时 timer');
  manifest2.resolve({ ok: true, text: () => Promise.resolve('#EXTM3U\n#EXTINF:2,\nseg1.ts\n') });
  await flush();
  assert.equal(rt2.fetchCalls.length, 1, 'abort 后不得再请求分片');
});

test('P2-13 预取：MP4 隐藏 video 在 loadeddata/error 或 15s 超时后暂停、清 src、load 并移除；stopPrefetch 同步清理', async () => {
  for (const mode of ['loadeddata', 'error', 'timeout', 'stop']) {
    const rt = makePrefetchRuntime();
    rt.visible();
    rt.setApi(() => Promise.resolve({ url: 'https://cdn.example/direct.mp4', type: 'mp4', quality: { options: [] } }));
    rt.ctx.prefetchNext({ duration: 100, currentTime: 95 });
    await flush();
    assert.equal(rt.videos.length, 1, mode + ': 应创建 1 个预热 video');
    const v = rt.videos[0];
    assert.equal(v.src, 'https://cdn.example/direct.mp4');
    assert.ok(rt.body.children.includes(v), mode + ': 应挂到 body');
    if (mode === 'timeout') rt.clock.advance(15000);
    else if (mode === 'stop') rt.ctx.stopPrefetch();
    else v.dispatch(mode);
    if (mode !== 'stop') assert.equal(rt.ctx.prefetchEl, null, mode + ': 应清空 prefetchEl 引用');
    assert.equal(v.src, '', mode + ': 应清空 src');
    assert.equal(v.paused, true, mode + ': 应暂停');
    assert.ok(v.loadCalls >= 1, mode + ': 应调用 load() 释放资源');
    assert.equal(v.parentNode, null, mode + ': 应从 DOM 移除');
    assert.equal(rt.clock.pending(), 0, mode + ': 不应残留 timer');
  }
});

test('P2-13 预取：缓存键/TTL 校验；debug 3 参 warmPrefetchUrl 向后兼容', async () => {
  const rt = makePrefetchRuntime();
  rt.visible();
  rt.setApi(() => Promise.resolve({ url: 'https://cdn.example/first.mp4', type: 'mp4', quality: { options: [] } }));
  rt.ctx.prefetchNext({});
  await flush();
  assert.equal(rt.calls.length, 1);
  const key = rt.ctx.episodePlayKey(0, 1);
  // 同 key 且有效 TTL：不重复请求
  rt.ctx.prefetchNext({});
  await flush();
  assert.equal(rt.calls.length, 1, '有效缓存应命中且不再请求');
  // 过期 TTL：重新请求
  rt.ctx.prefetchCache.get(key).at = Date.now() - 301000;
  rt.setApi(() => Promise.resolve({ url: 'https://cdn.example/second.mp4', type: 'mp4', quality: { options: [] } }));
  rt.ctx.prefetchNext({});
  await flush();
  assert.equal(rt.calls.length, 2, '过期 TTL 应重新预取');
  assert.equal(rt.ctx.prefetchCache.get(key).url, 'https://cdn.example/second.mp4');
  // 旧格式缓存没有 key：不得误命中
  rt.ctx.prefetchCache.set(key, { at: Date.now(), play: { url: 'https://cdn.example/legacy.mp4' }, url: 'https://cdn.example/legacy.mp4' });
  assert.equal(rt.ctx.readPrefetchedPlay(key), null, '无 key 归属的旧缓存不得命中');
  rt.ctx.stopPrefetch();
  // debug 3 参兼容
  const rt2 = makePrefetchRuntime();
  rt2.visible();
  rt2.setFetch(() => Promise.resolve({ ok: true, text: () => Promise.resolve('#EXTM3U\n#EXT-X-ENDLIST\n') }));
  rt2.ctx.warmPrefetchUrl('https://cdn.example/direct.mp4', 'mp4', rt2.ctx.episodePlayKey(0, 1));
  assert.equal(rt2.videos.length, 1, '3 参调试调用仍应能预热 MP4');
  rt2.ctx.stopPrefetch();
  assert.equal(rt2.clock.pending(), 0);
});

// ---------------- P2-13 回退 ----------------
function makeFallbackRuntime() {
  const app = read(APP);
  // showPlayerError 现在会读 compatOption()（PR #31 兼容档兜底）；把真实 helper 一并注入。
  const code = between(app, 'function compatOption() {', '// 比当前档低') + '\n' + between(app, '// ---- 播放错误提示、加载超时与一键切源 ----', '// 倍速播放时按倍速放大');
  const clock = makeClock();
  const els = new Map();
  function el(id) {
    if (!els.has(id)) {
      const hidden = id === 'playerError' || id === 'btnPlayerFallback';
      const e = makeEl('div', hidden ? 'hidden' : '');
      if (id === 'btnPlayerSwitch') e.disabled = false;
      els.set(id, e);
    }
    return els.get(id);
  }
  const state = {
    viewSource: 'srcA', detail: { id: 'd1', title: '测试剧', lines: [] }, line: 0, epIdx: 0, playToken: 5,
    fallback: null, fallbackLoading: false, rate: 1, qualityKey: 'auto', qualityOptions: [], sources: [],
  };
  const calls = [];
  const events = [];
  let apiImpl = () => Promise.resolve({ candidates: [] });
  const ctx = {
    console, Date, Promise, AbortController,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    state, document: { querySelector() { return null; }, querySelectorAll() { return []; }, addEventListener() {} },
    $: el,
    api: (p, body, o) => { calls.push({ path: p, body, opts: o }); return apiImpl(p, body, o); },
    toast: (m) => events.push('toast:' + m),
    closePlayer: () => events.push('closePlayer'),
    openDetail: (id, source) => events.push('openDetail:' + id + ':' + source),
    setActiveSource: (id) => { events.push('setActiveSource:' + id); return Promise.resolve(); },
    doSearch: () => events.push('doSearch'),
    hidePlayerLoading: () => events.push('hidePlayerLoading'),
    showPlayerUi: (v) => events.push('showPlayerUi:' + v),
    wakePlayerUi: (v) => events.push('wakePlayerUi:' + v),
    optionByKey: () => null,
    window: { prompt: () => null },
    addEventListener() {}, removeEventListener() {},
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx, { filename: 'web/app.js#fallback' });
  return {
    ctx, state, calls, events, clock,
    el,
    setApi(fn) { apiImpl = fn; },
  };
}

test('P2-13 回退：hidePlayerError/showPlayerError 同步复位 loading 并 abort 在途请求，迟到响应不回写候选/按钮', async () => {
  const rt = makeFallbackRuntime();
  const d = deferred();
  rt.setApi(() => d.promise);
  rt.ctx.showPlayerError('播放失败');
  assert.equal(rt.calls.length, 1, 'showPlayerError 应触发降级检索');
  assert.equal(rt.state.fallbackLoading, true);
  const sig = rt.calls[0].opts && rt.calls[0].opts.signal;
  assert.ok(sig, '降级请求必须带 AbortSignal');
  assert.equal(rt.el('playerError').classList.contains('hidden'), false);
  assert.equal(rt.el('btnPlayerFallback').classList.contains('hidden'), true);
  rt.ctx.hidePlayerError();
  assert.equal(rt.state.fallbackLoading, false, 'hidePlayerError 必须同步复位 fallbackLoading');
  assert.equal(sig.aborted, true, 'hidePlayerError 必须 abort 在途降级请求');
  assert.equal(rt.clock.pending(), 0, 'hidePlayerError 必须清掉超时 timer');
  assert.equal(rt.el('playerError').classList.contains('hidden'), true);
  d.resolve({ candidates: [{ id: 'other', source: 'sOther', name: '其它源', targetIndex: 2 }] });
  await flush();
  assert.equal(rt.state.fallback, null, '隐藏后迟到响应不得写候选');
  assert.equal(rt.el('btnPlayerFallback').classList.contains('hidden'), true, '隐藏后不得重新显示降级按钮');
  // 新一轮同上下文请求立即生效（不被旧 loading 布尔锁死）
  rt.setApi(() => Promise.resolve({ candidates: [{ id: 'n', source: 'sn', name: '新源', targetIndex: 0 }] }));
  rt.ctx.loadFallback();
  await flush();
  assert.equal(rt.calls.length, 2, 'hide 后再次 loadFallback 应发起新请求');
  assert.equal(rt.state.fallback.name, '新源');
  assert.equal(rt.el('btnPlayerFallback').classList.contains('hidden'), false);
});

test('P2-13 回退：同上下文在途去重；上下文变化后只保留最新请求，旧成功/旧失败不覆盖候选、不复位新 loading/按钮', async () => {
  const rt = makeFallbackRuntime();
  const d1 = deferred(); const d2 = deferred();
  let n = 0;
  rt.setApi(() => { n += 1; return n === 1 ? d1.promise : d2.promise; });
  rt.ctx.loadFallback();
  assert.equal(rt.calls.length, 1);
  assert.equal(rt.state.fallbackLoading, true);
  rt.ctx.loadFallback();
  assert.equal(rt.calls.length, 1, '同上下文重复失败触发应去重');
  const sig1 = rt.calls[0].opts.signal;
  rt.state.epIdx = 1; // 新的一集
  rt.ctx.loadFallback();
  assert.equal(rt.calls.length, 2, '上下文变化后必须发起新请求，不能被旧 loading 拦住');
  assert.equal(sig1.aborted, true, '新请求应取消旧请求');
  const sig2 = rt.calls[1].opts.signal;
  d2.resolve({ candidates: [{ id: 'b', source: 'sB', name: 'B源', targetIndex: 2 }] });
  await flush();
  assert.equal(rt.state.fallbackLoading, false);
  assert.equal(rt.state.fallback && rt.state.fallback.name, 'B源');
  assert.equal(rt.el('btnPlayerFallback').textContent, '换到「B源」看第 3 集');
  assert.equal(rt.el('btnPlayerFallback').classList.contains('hidden'), false);
  d1.resolve({ candidates: [{ id: 'a', source: 'sA', name: 'A源', targetIndex: 0 }] });
  await flush();
  assert.equal(rt.state.fallback && rt.state.fallback.name, 'B源', '旧请求迟到成功不得覆盖最新候选');
  assert.equal(rt.el('btnPlayerFallback').textContent, '换到「B源」看第 3 集', '旧请求不得改 UI 文案');
  rt.ctx.hidePlayerError();
  assert.equal(rt.state.fallbackLoading, false);

  // 旧请求失败不得复位新请求仍在途的 loading
  const rt2 = makeFallbackRuntime();
  const a = deferred(); const b = deferred();
  let m = 0;
  rt2.setApi(() => { m += 1; return m === 1 ? a.promise : b.promise; });
  rt2.ctx.loadFallback();
  rt2.state.epIdx = 2;
  rt2.ctx.loadFallback();
  const sigB = rt2.calls[1].opts.signal;
  a.reject(new Error('old failed'));
  await flush();
  assert.equal(rt2.state.fallbackLoading, true, '旧请求失败不得复位新请求的 loading');
  assert.equal(sigB.aborted, false, '旧请求收尾不得取消新请求');
  b.resolve({ candidates: [{ id: 'c', source: 'sC', name: 'C源', targetIndex: 4 }] });
  await flush();
  assert.equal(rt2.state.fallbackLoading, false);
  assert.equal(rt2.state.fallback.name, 'C源');
  assert.equal(rt2.el('btnPlayerFallback').textContent, '换到「C源」看第 5 集');
});

test('P2-13 回退：最新请求超时/网络错误干净复位 loading，超时 abort；之后同上下文可重新检索', async () => {
  const rt = makeFallbackRuntime();
  const d = deferred();
  let n = 0;
  rt.setApi(() => { n += 1; return n === 1 ? d.promise : Promise.resolve({ candidates: [{ id: 'ok', source: 'sOk', name: 'OK源', targetIndex: 1 }] }); });
  rt.ctx.loadFallback();
  const sig = rt.calls[0].opts.signal;
  rt.clock.advance(7999);
  assert.equal(sig.aborted, false, '未到 8s 不应提前超时');
  assert.equal(rt.state.fallbackLoading, true);
  rt.clock.advance(1);
  assert.equal(sig.aborted, true, '8s 超时应 abort 请求');
  assert.equal(rt.state.fallbackLoading, false, '最新请求超时应复位 loading');
  assert.equal(rt.clock.pending(), 0, '超时后不应残留 timer');
  d.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  await flush();
  assert.equal(rt.state.fallbackLoading, false);
  assert.equal(rt.state.fallback, null);
  rt.ctx.loadFallback();
  await flush();
  assert.equal(rt.calls.length, 2, '超时后同上下文应可重新检索');
  assert.equal(rt.state.fallback.name, 'OK源');
  assert.equal(rt.el('btnPlayerFallback').classList.contains('hidden'), false);

  // 最新请求网络错误
  const rt2 = makeFallbackRuntime();
  let k = 0;
  rt2.setApi(() => { k += 1; return k === 1 ? Promise.reject(new Error('network down')) : Promise.resolve({ candidates: [{ id: 'ok2', source: 's2', name: '二次源', targetIndex: 0 }] }); });
  rt2.ctx.loadFallback();
  await flush();
  assert.equal(rt2.state.fallbackLoading, false, '最新请求网络错误应复位 loading');
  assert.equal(rt2.clock.pending(), 0, '失败后应清掉 timer');
  assert.equal(rt2.el('btnPlayerFallback').classList.contains('hidden'), true);
  rt2.ctx.loadFallback();
  await flush();
  assert.equal(rt2.state.fallback.name, '二次源');
});

test('P2-13 回退：过期候选 useFallback 静默（不关播放器/不跳转/不设 pendingPlay/不 toast），当前候选正常跳转', async () => {
  const rt = makeFallbackRuntime();
  rt.setApi(() => Promise.resolve({ candidates: [{ id: 'other', source: 'sOther', name: '其它源', targetIndex: 2 }] }));
  rt.ctx.loadFallback();
  await flush();
  assert.equal(rt.state.fallback.name, '其它源');
  rt.state.playToken += 1; // 重开播放器/上下文换代
  rt.ctx.useFallback();
  assert.equal(rt.state.fallback, null, '过期候选应清掉');
  assert.equal(rt.el('btnPlayerFallback').classList.contains('hidden'), true);
  assert.equal(rt.state.pendingPlay, undefined, '过期候选不得设置 pendingPlay');
  assert.equal(rt.events.some((e) => e.startsWith('closePlayer') || e.startsWith('openDetail') || e.startsWith('toast')), false, '过期候选不得操作界面/提示');
  // 无候选仍走旧 toast
  rt.ctx.useFallback();
  assert.ok(rt.events.includes('toast:暂时没找到同剧的其它源'));
  // 当前候选正常
  rt.events.length = 0;
  rt.state.epIdx = 1;
  rt.ctx.loadFallback();
  await flush();
  rt.ctx.useFallback();
  assert.equal(rt.state.pendingPlay, 2);
  assert.ok(rt.events.includes('closePlayer'));
  assert.ok(rt.events.includes('openDetail:other:sOther'));
  assert.ok(rt.events.some((e) => e.startsWith('toast:正在换到 其它源 第 3 集')));
});

test('P2-13 回退：switchPlaybackSource 只在当前上下文用候选/回退选源；去重、超时、错误和过期响应不误解锁或误弹窗', async () => {
  // 当前候选直接跳转，不再请求
  const rt = makeFallbackRuntime();
  rt.setApi(() => Promise.resolve({ candidates: [{ id: 'other', source: 'sOther', name: '其它源', targetIndex: 2 }] }));
  rt.ctx.loadFallback();
  await flush();
  rt.ctx.switchPlaybackSource();
  assert.equal(rt.calls.length, 1, '已有当前候选时不应重复请求');
  assert.ok(rt.events.includes('openDetail:other:sOther'));
  assert.equal(rt.state.pendingPlay, 2);

  // 无候选：请求在途去重，成功结果跳转并恢复按钮/loading
  const rt2 = makeFallbackRuntime();
  const d = deferred();
  rt2.setApi(() => d.promise);
  rt2.ctx.switchPlaybackSource();
  assert.equal(rt2.calls.length, 1);
  assert.equal(rt2.el('btnPlayerSwitch').disabled, true, '换源检索期间按钮应禁用');
  assert.equal(rt2.state.fallbackLoading, true);
  const sig = rt2.calls[0].opts && rt2.calls[0].opts.signal;
  assert.ok(sig, '换源检索应带 AbortSignal');
  rt2.ctx.switchPlaybackSource();
  assert.equal(rt2.calls.length, 1, '同上下文在途换源请求应去重');
  d.resolve({ candidates: [{ id: 'n', source: 'sN', name: '新源', targetIndex: 0 }] });
  await flush();
  assert.equal(rt2.state.fallbackLoading, false);
  assert.equal(rt2.el('btnPlayerSwitch').disabled, false);
  assert.ok(rt2.events.includes('openDetail:n:sN'));
  assert.equal(rt2.state.pendingPlay, 0);

  // 上下文变化后的新请求：旧请求失败不得解锁/弹选源；新请求空结果才回退选源
  const rt3 = makeFallbackRuntime();
  const d1 = deferred(); const d2 = deferred();
  let n = 0;
  rt3.setApi(() => { n += 1; return n === 1 ? d1.promise : d2.promise; });
  rt3.ctx.switchPlaybackSource();
  const sig1 = rt3.calls[0].opts.signal;
  rt3.state.playToken += 1;
  rt3.ctx.switchPlaybackSource();
  assert.equal(rt3.calls.length, 2, '上下文变化后换源检索应能重新发起');
  assert.equal(sig1.aborted, true, '新一轮应 abort 旧换源请求');
  const sig2 = rt3.calls[1].opts.signal;
  d1.reject(new Error('old switch failed'));
  await flush();
  assert.equal(rt3.state.fallbackLoading, true, '旧换源失败不得复位新请求 loading');
  assert.equal(rt3.el('btnPlayerSwitch').disabled, true, '旧换源失败不得提前恢复按钮');
  assert.equal(rt3.events.some((e) => e.startsWith('toast:没有其他可用数据源')), false, '旧请求不得触发选源面板');
  d2.resolve({ candidates: [] });
  await flush();
  assert.equal(sig2.aborted, false);
  assert.equal(rt3.state.fallbackLoading, false);
  assert.equal(rt3.el('btnPlayerSwitch').disabled, false);
  assert.ok(rt3.events.filter((e) => e.startsWith('toast:没有其他可用数据源')).length === 1, '最新请求无候选时应回退到普通选源');

  // 超时只触发一次选源并恢复按钮；迟到 reject 不重复触发
  const rt4 = makeFallbackRuntime();
  const t = deferred();
  rt4.setApi(() => t.promise);
  rt4.ctx.switchPlaybackSource();
  const sigT = rt4.calls[0].opts.signal;
  rt4.clock.advance(8000);
  assert.equal(sigT.aborted, true);
  assert.equal(rt4.state.fallbackLoading, false);
  assert.equal(rt4.el('btnPlayerSwitch').disabled, false);
  assert.equal(rt4.events.filter((e) => e.startsWith('toast:没有其他可用数据源')).length, 1);
  t.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  await flush();
  assert.equal(rt4.events.filter((e) => e.startsWith('toast:没有其他可用数据源')).length, 1, '超时后的迟到 reject 不得重复弹选源');
  assert.equal(rt4.clock.pending(), 0);

  // 网络错误：复位按钮/loading 并回退选源
  const rt5 = makeFallbackRuntime();
  rt5.setApi(() => Promise.reject(new Error('fallback down')));
  rt5.ctx.switchPlaybackSource();
  await flush();
  assert.equal(rt5.state.fallbackLoading, false);
  assert.equal(rt5.el('btnPlayerSwitch').disabled, false);
  assert.equal(rt5.events.filter((e) => e.startsWith('toast:没有其他可用数据源')).length, 1);
});

// ---------------- P3-1 OTA 设置与错误提示 ----------------
function makeOtaRuntime() {
  const app = read(APP);
  const code = between(app, 'function otaSetNotice(', 'function loadSources()');
  const clock = makeClock();
  const els = new Map();
  function el(id) {
    if (els.has(id)) return els.get(id);
    let e;
    if (id === 'otaModeGroup' || id === 'otaLineGroup') {
      const attr = id === 'otaModeGroup' ? 'data-mode' : 'data-line';
      const items = id === 'otaModeGroup'
        ? ['notify', 'idle', 'realtime', 'off'].map((v) => { const b = makeEl('button'); b.setAttribute(attr, v); return b; })
        : ['auto', 'github', 'mirror'].map((v) => { const b = makeEl('button'); b.setAttribute(attr, v); return b; });
      e = makeEl('div');
      e._items = items;
      e.querySelectorAll = (sel) => (sel === '[' + attr + ']' ? items : []);
    } else {
      e = makeEl(['otaWindowStart', 'otaWindowEnd', 'otaInterval'].includes(id) ? 'input' : 'div');
    }
    els.set(id, e);
    return e;
  }
  const modeBtns = el('otaModeGroup')._items;
  const lineBtns = el('otaLineGroup')._items;
  const mirrorBtn = lineBtns.find((b) => b.getAttribute('data-line') === 'mirror');
  const document = {
    activeElement: null,
    createElement(tag) { return makeEl(tag); },
    querySelector(sel) {
      if (sel === '#otaLineGroup [data-line="mirror"]') return mirrorBtn;
      return null;
    },
    querySelectorAll() { return []; },
    addEventListener() {},
  };
  const state = { serverVersion: '0.18.0', ota: { status: null, busy: false, hintAt: 0, hint: null, timer: null } };
  const calls = { api: [], post: [], toast: [] };
  let apiStatus = makeOtaStatus();
  let postImpl = () => Promise.resolve({ ok: true });
  const ctx = {
    console, Date, Promise,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    state, document, $: el, window: { confirm: () => true, prompt: () => null },
    OTA_JOB_TEXT: { idle: '空闲', checking: '正在检查', preparing: '准备更新', downloading: '正在下载补丁', verifying: '正在校验', applying: '正在写入', restarting: '正在重启', restart_required: '等待手动重启', error: '出错' },
    OTA_MODE_TEXT: { notify: '仅限通知', idle: '闲时静默', realtime: '实时自动', off: '关闭' },
    api: (p, body) => { calls.api.push({ path: p, body }); return Promise.resolve(apiStatus); },
    postJson: (p, body) => { calls.post.push({ path: p, body }); return postImpl(p, body); },
    loadOtaHint: () => Promise.resolve(null),
    otaFmtTime: (ts) => ts ? String(ts) : '尚未检查',
    otaFmtSize: (n) => n ? String(n) + ' B' : '',
    syncBanners: () => {},
    toast: (m) => calls.toast.push(m),
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx, { filename: 'web/app.js#ota' });
  // 横幅提示不在本组测试范围：替换掉真实 loadOtaHint，避免它额外请求 /api/update 干扰 otaPost 的顺序断言。
  ctx.loadOtaHint = () => Promise.resolve(null);
  return {
    ctx, state, calls, els, el, modeBtns, lineBtns, mirrorBtn, document, clock,
    setApiStatus(st) { apiStatus = st; },
    setPost(fn) { postImpl = fn; },
  };
}
function makeOtaStatus(over = {}) {
  return Object.assign({
    configured: true, version: '0.18.0', baseVersion: '0.17.0', mode: 'notify', line: 'auto',
    windowStart: 3, windowEnd: 6, checkIntervalMinutes: 360, autoEnabled: true,
    latest: null, lastCheckAt: 0, lastError: '', applied: [], pending: null, restartRequired: false,
    job: { phase: 'idle', message: '', error: '' },
    safe: { ok: true, streams: 0, transcodes: 0 }, lastBoot: null,
    mirror: true, mirrorCustom: false, mirrorPublic: true, factoryReady: false,
  }, over);
}

test('P3-1 OTA：index.html 提供可编辑的整点/分钟输入（15–1440 无 0 小时文案），hero 只承诺启动失败自动回滚，提示条非自动刷新', () => {
  const html = read(HTML);
  const start = html.match(/<input[^>]*id="otaWindowStart"[^>]*>/);
  const end = html.match(/<input[^>]*id="otaWindowEnd"[^>]*>/);
  const interval = html.match(/<input[^>]*id="otaInterval"[^>]*>/);
  assert.ok(start, '缺少可编辑的开始整点输入 #otaWindowStart');
  assert.ok(end, '缺少可编辑的结束整点输入 #otaWindowEnd');
  assert.ok(interval, '缺少可编辑的分钟输入 #otaInterval');
  for (const [name, tag] of [['start', start[0]], ['end', end[0]]]) {
    assert.ok(/type="number"/.test(tag), name + ' 应为 number');
    assert.ok(/min="0"/.test(tag) && /max="23"/.test(tag) && /step="1"/.test(tag), name + ' 应限定 0–23 整点');
  }
  assert.ok(/min="15"/.test(interval[0]) && /max="1440"/.test(interval[0]) && /step="1"/.test(interval[0]), '间隔输入应支持后端 15–1440 范围');
  assert.ok(!/<select[^>]*id="otaInterval"/.test(html), '不能再是只含 4 个档位的 select');
  assert.ok(/id="otaIntervalHint"/.test(html), '缺少间隔说明 #otaIntervalHint');
  assert.ok(/只有新版本启动失败时自动回滚到更新前版本/.test(html), 'hero 必须限定只有启动失败自动回滚');
  assert.ok(!/平滑重启；失败自动回滚到更新前版本/.test(html), '不能泛化失败自动回滚');
  assert.ok(/id="swUpdateNotice"/.test(html) && /id="swUpdateApply"/.test(html) && /id="swUpdateLater"/.test(html), '缺少非打断的 SW 更新提示控件');
  const css = read(path.join(ROOT, 'web', 'style.css'));
  assert.ok(/\.sw-update\{/.test(css) && /\.ota-number-input\{/.test(css), '缺少更新提示/OTA 数字输入样式');
});

test('P3-1 OTA：间隔按分钟精确显示（15/30/60/90/360/1440），窗口预览处理跨夜与全天', () => {
  const rt = makeOtaRuntime();
  assert.equal(rt.ctx.otaFormatInterval(15), '每 15 分钟');
  assert.equal(rt.ctx.otaFormatInterval(30), '每 30 分钟');
  assert.equal(rt.ctx.otaFormatInterval(59), '每 59 分钟');
  assert.equal(rt.ctx.otaFormatInterval(60), '每 1 小时');
  assert.equal(rt.ctx.otaFormatInterval(90), '每 1 小时 30 分钟');
  assert.equal(rt.ctx.otaFormatInterval(360), '每 6 小时');
  assert.equal(rt.ctx.otaFormatInterval(1440), '每 24 小时');
  assert.equal(rt.ctx.otaWindowText(3, 6), '03:00 – 06:00');
  assert.equal(rt.ctx.otaWindowText(23, 2), '23:00 – 02:00（次日）');
  assert.equal(rt.ctx.otaWindowText(4, 4), '04:00 – 04:00（全天）');
});

test('P3-1 OTA：renderOtaStatus 同步可编辑控件/预览/说明，15 分钟不显示每 0 小时，编辑中的输入不被轮询覆盖', () => {
  const rt = makeOtaRuntime();
  const st = makeOtaStatus({ checkIntervalMinutes: 15, windowStart: 23, windowEnd: 2 });
  rt.ctx.renderOtaStatus(st);
  assert.equal(rt.el('otaInterval').value, '15');
  assert.ok(rt.el('otaIntervalHint').textContent.includes('每 15 分钟'));
  assert.ok(!rt.el('otaIntervalHint').textContent.includes('每 0 小时'));
  assert.equal(rt.el('otaWindowStart').value, '23');
  assert.equal(rt.el('otaWindowEnd').value, '2');
  assert.equal(rt.el('otaWindow').textContent, '23:00 – 02:00（次日）');
  // 用户正在编辑时，轮询结果不得覆盖输入框的值
  rt.el('otaInterval').value = '45';
  rt.document.activeElement = rt.el('otaInterval');
  rt.ctx.renderOtaStatus(makeOtaStatus({ checkIntervalMinutes: 360 }));
  assert.equal(rt.el('otaInterval').value, '45', 'activeElement 正在编辑的输入框不应被轮询回写');
  rt.document.activeElement = null;
  rt.ctx.renderOtaStatus(makeOtaStatus({ checkIntervalMinutes: 90, windowStart: 0, windowEnd: 0 }));
  assert.equal(rt.el('otaInterval').value, '90');
  assert.ok(rt.el('otaIntervalHint').textContent.includes('每 1 小时 30 分钟'));
  assert.equal(rt.el('otaWindowStart').value, '0');
  assert.equal(rt.el('otaWindowEnd').value, '0');
  assert.equal(rt.el('otaWindow').textContent, '00:00 – 00:00（全天）');
  rt.ctx.renderOtaStatus(makeOtaStatus({ checkIntervalMinutes: 1440 }));
  assert.equal(rt.el('otaInterval').value, '1440');
  assert.ok(rt.el('otaIntervalHint').textContent.includes('每 24 小时'));
});

test('P3-1 OTA：间隔/窗口编辑校验边界并 POST 合法整数值；非法输入不保存、恢复服务端值并提示；保存失败回滚控件', async () => {
  const rt = makeOtaRuntime();
  rt.state.ota.status = makeOtaStatus({ checkIntervalMinutes: 360, windowStart: 3, windowEnd: 6 });
  rt.ctx.renderOtaStatus(rt.state.ota.status);
  const posts = [];
  rt.ctx.otaPost = (p, body) => {
    posts.push({ path: p, body });
    return Promise.resolve({ settings: Object.assign({}, rt.state.ota.status, body) });
  };
  // 合法边界：15、1440
  rt.el('otaInterval').value = '15';
  rt.ctx.otaCommitInterval();
  await flush();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].path, '/api/update/settings');
  assert.equal(JSON.stringify(posts[0].body), JSON.stringify({ checkIntervalMinutes: 15 }));
  assert.equal(rt.state.ota.status.checkIntervalMinutes, 15);
  assert.equal(rt.el('otaInterval').value, '15');
  assert.ok(rt.el('otaIntervalHint').textContent.includes('每 15 分钟'));
  rt.el('otaInterval').value = '1440';
  rt.ctx.otaCommitInterval();
  await flush();
  assert.equal(posts.length, 2);
  assert.equal(posts[1].body.checkIntervalMinutes, 1440);
  assert.equal(rt.state.ota.status.checkIntervalMinutes, 1440);
  assert.ok(rt.el('otaIntervalHint').textContent.includes('每 24 小时'));
  // 未变化不重复保存
  rt.el('otaInterval').value = '1440';
  rt.ctx.otaCommitInterval();
  await flush();
  assert.equal(posts.length, 2, '未变化的间隔不应重复 POST');
  // 非法输入
  for (const bad of ['', '0', '14', '1441', '15.5', '-15', 'abc', '1e2', '010x']) {
    rt.el('otaInterval').value = bad;
    rt.ctx.otaCommitInterval();
    await flush();
    assert.equal(posts.length, 2, '非法间隔 ' + JSON.stringify(bad) + ' 不应 POST');
    assert.equal(rt.state.ota.status.checkIntervalMinutes, 1440);
    assert.equal(rt.el('otaInterval').value, '1440', '非法间隔 ' + JSON.stringify(bad) + ' 应恢复服务端值');
    assert.ok(rt.el('otaIntervalHint').textContent.includes('每 24 小时'));
    assert.ok(rt.el('otaNotice').textContent.includes('15–1440'));
    assert.ok(rt.el('otaNotice').className.includes('err'));
  }
  // 窗口合法：跨夜
  rt.el('otaWindowStart').value = '23'; rt.el('otaWindowEnd').value = '2';
  rt.ctx.otaCommitWindow();
  await flush();
  assert.equal(posts.length, 3);
  assert.equal(JSON.stringify(posts[2].body), JSON.stringify({ windowStart: 23, windowEnd: 2 }));
  assert.equal(rt.state.ota.status.windowStart, 23);
  assert.equal(rt.state.ota.status.windowEnd, 2);
  assert.equal(rt.el('otaWindow').textContent, '23:00 – 02:00（次日）');
  // 窗口非法
  for (const [a, b] of [['-1', '2'], ['24', '2'], ['3', '24'], ['3', '6.5'], ['', '6'], ['abc', '6'], ['5', '']]) {
    rt.el('otaWindowStart').value = a; rt.el('otaWindowEnd').value = b;
    rt.ctx.otaCommitWindow();
    await flush();
    assert.equal(posts.length, 3, '非法窗口 ' + a + '/' + b + ' 不应 POST');
    assert.equal(rt.el('otaWindowStart').value, '23');
    assert.equal(rt.el('otaWindowEnd').value, '2');
    assert.ok(rt.el('otaNotice').textContent.includes('0–23'));
    assert.ok(rt.el('otaNotice').className.includes('err'));
  }
  // 输入事件预览
  rt.el('otaWindowStart').value = '5'; rt.el('otaWindowEnd').value = '6';
  rt.ctx.otaPreviewWindowInputs();
  assert.equal(rt.el('otaWindow').textContent, '05:00 – 06:00');
  rt.el('otaWindowStart').value = '25';
  rt.ctx.otaPreviewWindowInputs();
  assert.equal(rt.el('otaWindow').textContent, '请输入 0–23 的整点');
  rt.el('otaInterval').value = '90';
  rt.ctx.otaPreviewIntervalInput();
  assert.ok(rt.el('otaIntervalHint').textContent.includes('每 1 小时 30 分钟'));
  rt.el('otaInterval').value = '10';
  rt.ctx.otaPreviewIntervalInput();
  assert.ok(rt.el('otaIntervalHint').textContent.includes('15–1440'));

  // 保存失败（otaPost 返回 null）时编辑过的控件退回服务端确认值
  const rt2 = makeOtaRuntime();
  rt2.state.ota.status = makeOtaStatus({ checkIntervalMinutes: 90, windowStart: 1, windowEnd: 5 });
  rt2.ctx.renderOtaStatus(rt2.state.ota.status);
  rt2.ctx.otaPost = () => Promise.resolve(null);
  rt2.el('otaInterval').value = '120';
  rt2.ctx.otaCommitInterval();
  await flush();
  assert.equal(rt2.el('otaInterval').value, '90', '保存失败后间隔控件应恢复服务端值');
  rt2.el('otaWindowStart').value = '2';
  rt2.ctx.otaCommitWindow();
  await flush();
  assert.equal(rt2.el('otaWindowStart').value, '1', '保存失败后窗口控件应恢复服务端值');
  assert.equal(rt2.el('otaWindowEnd').value, '5');
});

test('P3-1 OTA：失败提示按 phase 与实际恢复事实生成（检查失败/写入失败/回滚成功/回滚未完成/出厂恢复失败/启动自动回滚）', () => {
  const rt = makeOtaRuntime();
  const notice = (st) => rt.ctx.otaNoticeForStatus(st);
  // 检查失败：未应用补丁
  let n = notice(makeOtaStatus({ job: { phase: 'error', message: '检查更新失败', error: '网络超时' } }));
  assert.ok(n.text.includes('检查更新失败') && n.text.includes('尚未应用补丁') && n.text.includes('不受影响'), '检查失败不能谎称已写文件/已恢复');
  assert.ok(!n.text.includes('已回滚') && !n.text.includes('已按备份') && !n.text.includes('文件已按备份还原'));
  assert.equal(n.kind, 'err');
  // 写入失败但无恢复事实：不能声称已自动回滚
  n = notice(makeOtaStatus({ job: { phase: 'error', message: '更新失败', error: '校验和不匹配' } }));
  assert.ok(n.text.startsWith('更新失败：校验和不匹配') && n.text.includes('只有新版本启动失败才会自动回滚'), '无恢复事实时必须说明只有启动失败才回滚');
  assert.ok(!n.text.includes('已按备份恢复') && !n.text.includes('自动回滚未能完成') && !n.text.includes('文件已按备份还原'));
  assert.equal(n.kind, 'err');
  // 写入失败且已按备份回滚：事实文本
  n = notice(makeOtaStatus({ job: { phase: 'error', message: '写入补丁失败，已回滚：磁盘写入失败', error: '磁盘写入失败' } }));
  assert.ok(n.text.includes('已按备份恢复') && n.text.includes('当前运行版本不受影响'), '真实已回滚才可说明已恢复');
  assert.ok(!n.text.includes('回滚失败') && !n.text.includes('未能完成'));
  // 回滚未完成：文本 / 结构化事实
  for (const job of [
    { phase: 'error', message: '写入补丁失败，回滚未完成：磁盘错误', error: '磁盘错误' },
    { phase: 'error', message: '正在回滚到 v0.17.0', error: '权限不足' },
    { phase: 'error', message: '更新失败', error: '回滚失败：文件被占用' },
  ]) {
    n = notice(makeOtaStatus({ job }));
    assert.ok(n.text.includes('回滚失败') && n.text.includes('回滚未完成状态'), '回滚未完成必须明确警示: ' + JSON.stringify(job));
    assert.ok(!n.text.includes('已按备份恢复') && !n.text.includes('文件已按备份还原') && !n.text.includes('当前运行版本不受影响'), '回滚失败绝不能声称已恢复');
    assert.equal(n.kind, 'err');
  }
  // 结构化事实明确 restored:false / rollbackFailed:true
  for (const job of [
    { phase: 'error', message: '更新失败', error: 'disk error', restored: false },
    { phase: 'error', message: '更新失败', error: 'disk error', rollbackFailed: true },
  ]) {
    n = notice(makeOtaStatus({ job }));
    assert.ok(n.text.includes('更新失败') && n.text.includes('自动回滚未能完成'), '结构化未恢复必须警示: ' + JSON.stringify(job));
    assert.ok(!n.text.includes('已按备份恢复') && !n.text.includes('文件已按备份还原') && !n.text.includes('当前运行版本不受影响'), '回滚失败绝不能声称已恢复');
    assert.equal(n.kind, 'err');
  }
  // 结构化 restored:true / rollbackOk:true
  for (const job of [
    { phase: 'error', message: '更新失败', error: '写失败', restored: true },
    { phase: 'error', message: '更新失败', error: '写失败', rollbackOk: true },
    { phase: 'error', message: '更新失败', error: '已还原' },
  ]) {
    n = notice(makeOtaStatus({ job }));
    assert.ok(n.text.includes('已按备份恢复'), '有恢复事实才说明已恢复: ' + JSON.stringify(job));
    assert.ok(!n.text.includes('回滚失败') && !n.text.includes('未能完成'));
  }
  // 出厂恢复失败
  n = notice(makeOtaStatus({ job: { phase: 'error', message: '正在恢复出厂版本', error: '磁盘只读' } }));
  assert.ok(n.text.includes('恢复出厂版本失败') && n.text.includes('磁盘只读'));
  assert.ok(!n.text.includes('已按备份恢复') && !n.text.includes('文件已按备份还原'));
  // 启动失败自动回滚成功（lastBoot 事实）
  n = notice(makeOtaStatus({ job: { phase: 'idle', message: '', error: '' }, lastBoot: { rolledBack: true, version: '0.19.0' } }));
  assert.equal(n.kind, 'warn');
  assert.ok(n.text.includes('上次启动的 v0.19.0 启动失败，已自动回滚到更新前版本') && n.text.includes('可重试或换线路'));
  assert.ok(!n.text.includes('文件已按备份还原'));
  // 启动失败且自动回滚未完成
  n = notice(makeOtaStatus({ job: { phase: 'idle', message: '', error: '' }, lastBoot: { rolledBack: false, version: '0.19.0', error: '权限不足' } }));
  assert.equal(n.kind, 'err');
  assert.ok(n.text.includes('上次启动的 v0.19.0 启动失败，且自动回滚未完成：权限不足'));
  assert.ok(n.text.includes('恢复镜像出厂版本'));
  assert.ok(!n.text.includes('已自动回滚到更新前版本'));
  // pending 文案与状态渲染
  const pending = makeOtaStatus({ pending: { version: '0.19.0' } });
  n = notice(pending);
  assert.equal(n.kind, '');
  assert.ok(n.text.includes('等待重启确认') && n.text.includes('只有新版本启动失败才会自动还原'));
  rt.ctx.renderOtaStatus(pending);
  assert.equal(rt.el('otaNotice').textContent, n.text);
  // render 使用分类结果：check 失败
  rt.ctx.renderOtaStatus(makeOtaStatus({ job: { phase: 'error', message: '检查更新失败', error: 'timeout' } }));
  assert.ok(rt.el('otaNotice').textContent.includes('尚未应用补丁'));
  assert.ok(rt.el('otaNotice').className.includes('err'));
});

test('P3-1 OTA：otaPost 失败时先读回真实状态再把本次错误置顶，不被 loadOtaStatus 的异步 render 覆盖；设置成功只回写服务端返回字段', async () => {
  const rt = makeOtaRuntime();
  const base = makeOtaStatus({ pending: { version: '0.19.0' }, checkIntervalMinutes: 360, windowStart: 3, windowEnd: 6 });
  rt.state.ota.status = base;
  rt.ctx.renderOtaStatus(base);
  assert.ok(rt.el('otaNotice').textContent.includes('等待重启确认'));
  // 真实 otaPost 路径：postJson 拒绝，api('/api/update') 异步返回一个会写 notice 的状态
  const apiDeferred = deferred();
  rt.ctx.postJson = () => Promise.reject(new Error('检查间隔必须在 15–1440 分钟之间'));
  rt.ctx.api = (p) => { rt.calls.api.push({ path: p }); return apiDeferred.promise; };
  const result = rt.ctx.otaPost('/api/update/settings', { checkIntervalMinutes: 1 });
  await flush();
  // api 尚未返回：不能提前把错误显示出去后被覆盖，最终结果应等真实状态回来
  apiDeferred.resolve(makeOtaStatus({ pending: { version: '0.19.0' } }));
  const r = await result;
  await flush();
  assert.equal(r, null);
  assert.equal(rt.state.ota.busy, false);
  assert.equal(rt.el('otaNotice').textContent, '检查间隔必须在 15–1440 分钟之间', '本次操作错误必须置于异步状态 render 之后');
  assert.ok(rt.el('otaNotice').className.includes('err'));
  // 设置成功：部分字段缺失也不写 undefined，且只使用服务端返回的值
  rt.ctx.otaPost = (p, body) => Promise.resolve({ settings: { checkIntervalMinutes: 30, windowEnd: 5 } });
  rt.state.ota.status = makeOtaStatus({ mode: 'idle', line: 'github', checkIntervalMinutes: 360, windowStart: 3, windowEnd: 6 });
  rt.ctx.otaSaveSettings({ checkIntervalMinutes: 30 });
  await flush();
  assert.equal(rt.state.ota.status.checkIntervalMinutes, 30);
  assert.equal(rt.state.ota.status.windowEnd, 5);
  assert.equal(rt.state.ota.status.mode, 'idle', '返回中未包含的字段不应被覆盖');
  assert.equal(rt.state.ota.status.line, 'github');
  assert.equal(rt.el('otaInterval').value, '30');
  assert.ok(rt.el('otaIntervalHint').textContent.includes('每 30 分钟'));
});

// ---------------- P3-2 Service Worker / 版本更新提示 ----------------
function makeSwRuntime({ controller = false } = {}) {
  const app = read(APP);
  // reloadForUpdate 现在先过 allowAutoReload()（PR #31 的 30 秒自动刷新冷却闸）；
  // 该 helper 定义在 PWA 区块之前，按函数块边界一并注入（不执行 OTA 初始化）。
  const autoReloadCode = between(app, '// ---- 页面自动刷新保护 ----', '// OTA：启动问一次更新状态');
  const code = autoReloadCode + '\n' + between(app, '// PWA：注册 service worker', '// 版本探测：PWA');
  const clock = makeClock();
  const els = new Map();
  function el(id) {
    if (els.has(id)) return els.get(id);
    let e;
    if (id === 'player') e = makeEl('div', 'player hidden');
    else if (id === 'swUpdateNotice') e = makeEl('div', 'sw-update hidden');
    else if (id === 'rateMenu') e = makeEl('div', 'p-menu hidden');
    else if (id === 'qualityMenu') e = makeEl('div', 'qmenu hidden');
    // 所有播放器菜单（sleepMenu 及后续新增的 *Menu）默认都是 hidden：与 index.html 的初始类一致。
    // 之前漏了 sleepMenu，stub 返回无 hidden 的 div，appUpdateCanReload 误判「定时关闭菜单一直开着」。
    else if (id === 'sleepMenu' || /Menu$/.test(id)) e = makeEl('div', 'p-menu hidden');
    else if (id === 'pEpisodePanel') e = makeEl('div', 'p-drawer');
    else if (id === 'swUpdateApply' || id === 'swUpdateLater') e = makeEl('button');
    else e = makeEl('div');
    els.set(id, e);
    return e;
  }
  const docListeners = new Map();
  const document = {
    visibilityState: 'visible', activeElement: null, openModals: [], topbar: null, tbmenu: null,
    querySelectorAll(sel) { return String(sel).includes('.modal') ? document.openModals : []; },
    querySelector(sel) {
      if (sel === '.topbar.menu-open') return document.topbar;
      if (sel === '.tbmenu.open') return document.tbmenu;
      return null;
    },
    addEventListener(type, fn) { if (!docListeners.has(type)) docListeners.set(type, []); docListeners.get(type).push(fn); },
    removeEventListener(type, fn) { docListeners.set(type, (docListeners.get(type) || []).filter((f) => f !== fn)); },
    dispatch(type, ev = {}) { (docListeners.get(type) || []).slice().forEach((fn) => fn(Object.assign({ type, target: makeEl('body'), preventDefault() {}, stopPropagation() {} }, ev))); },
  };
  const location = { protocol: 'http:', reloadCalls: 0, reload() { location.reloadCalls += 1; } };
  const regListeners = new Map();
  const reg = {
    waiting: null, installing: null, updateCalls: 0,
    addEventListener(type, fn) { if (!regListeners.has(type)) regListeners.set(type, []); regListeners.get(type).push(fn); },
    dispatch(type, ev = {}) { (regListeners.get(type) || []).slice().forEach((fn) => fn(Object.assign({ type }, ev))); },
    update() { reg.updateCalls += 1; return Promise.resolve(); },
  };
  const calls = { register: 0, getRegistration: 0, registerArgs: [] };
  const swListeners = new Map();
  const sw = {
    controller: controller ? {} : null,
    addEventListener(type, fn) { if (!swListeners.has(type)) swListeners.set(type, []); swListeners.get(type).push(fn); },
    dispatch(type, ev = {}) { (swListeners.get(type) || []).slice().forEach((fn) => fn(Object.assign({ type }, ev))); },
    register(url) { calls.register += 1; calls.registerArgs.push(url); return Promise.resolve(reg); },
    getRegistration() { calls.getRegistration += 1; return Promise.resolve(reg); },
  };
  const navigator = { serviceWorker: sw };
  const winListeners = new Map();
  const window = {
    addEventListener(type, fn) { if (!winListeners.has(type)) winListeners.set(type, []); winListeners.get(type).push(fn); },
    dispatch(type, ev = {}) { (winListeners.get(type) || []).slice().forEach((fn) => fn(Object.assign({ type }, ev))); },
  };
  const ctx = {
    console, Date, Promise, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    state: {}, document, location, navigator, window, $: el,
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx, { filename: 'web/app.js#sw' });
  return { ctx, el, els, document, location, navigator, sw, reg, window, clock, calls };
}
function makeWorker(state) {
  const listeners = new Map();
  return {
    state,
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    setState(s) { this.state = s; (listeners.get('statechange') || []).slice().forEach((fn) => fn({ type: 'statechange', target: this })); },
  };
}

test('P3-2 SW：controllerchange 绝不直接 reload；首次 claim 静默；后续接管只显示非打断提示，用户点「立即刷新」才 reload 一次', async () => {
  // 已有 controller（老页面收到新 SW 接管）：这是 P2-13/P3-2 的直接回归点
  const rt = makeSwRuntime({ controller: true });
  rt.sw.dispatch('controllerchange');
  assert.equal(rt.location.reloadCalls, 0, 'controllerchange 本身绝不能直接 location.reload()');
  assert.equal(rt.ctx.appUpdate.ready, true);
  assert.equal(rt.ctx.appUpdate.reason, 'controllerchange');
  assert.equal(rt.el('swUpdateNotice').classList.contains('hidden'), false, '安全时应展示非打断更新提示');
  assert.ok(rt.el('swUpdateText').textContent.includes('新版本已准备好'));
  assert.equal(rt.el('swUpdateApply').classList.contains('hidden'), false);
  assert.equal(rt.el('swUpdateLater').textContent, '稍后');
  rt.el('swUpdateApply').dispatch('click');
  assert.equal(rt.location.reloadCalls, 1, '只有用户点击立即刷新才 reload');
  assert.equal(rt.ctx.appUpdate.applying, true);
  rt.ctx.flushAppUpdate();
  rt.el('swUpdateApply').dispatch('click');
  assert.equal(rt.location.reloadCalls, 1, '已在刷新中不得重复 reload');

  // 首次安装/首次 claim：静默，不提示不刷新；之后再次 controllerchange 才提示
  const rt2 = makeSwRuntime({ controller: false });
  rt2.window.dispatch('load');
  await flush();
  assert.equal(rt2.calls.register, 1);
  assert.equal(rt2.calls.registerArgs[0], '/sw.js');
  rt2.sw.controller = {};
  rt2.sw.dispatch('controllerchange');
  await flush();
  assert.equal(rt2.location.reloadCalls, 0);
  assert.equal(rt2.ctx.appUpdate.ready, false, '首次 claim 不应提示新版本');
  assert.equal(rt2.el('swUpdateNotice').classList.contains('hidden'), true);
  rt2.sw.dispatch('controllerchange');
  assert.equal(rt2.ctx.appUpdate.ready, true, '受控页面后续再接管应提示');
  assert.equal(rt2.location.reloadCalls, 0, '再次 controllerchange 也不得直接 reload');
  assert.equal(rt2.el('swUpdateNotice').classList.contains('hidden'), false);
});

test('P3-2 SW：播放中/弹窗/抽屉/菜单/输入焦点/后台时延迟提示；状态解除 flush 后才显示；稍后不 reload 且不重复打扰', async () => {
  const cases = [
    ['播放中', (rt) => { rt.el('player').classList.remove('hidden'); }, (rt) => { rt.el('player').classList.add('hidden'); }],
    ['modal 打开', (rt) => { rt.document.openModals.push(makeEl('div', 'modal')); }, (rt) => { rt.document.openModals.length = 0; }],
    ['dialog open', (rt) => { rt.document.openModals.push(Object.assign(makeEl('dialog'), { open: true })); }, (rt) => { rt.document.openModals.length = 0; }],
    ['分集抽屉打开', (rt) => { rt.el('pEpisodePanel').classList.add('open'); }, (rt) => { rt.el('pEpisodePanel').classList.remove('open'); }],
    ['移动菜单打开', (rt) => { rt.document.topbar = makeEl('div', 'topbar menu-open'); }, (rt) => { rt.document.topbar = null; }],
    ['顶栏下拉菜单打开', (rt) => { rt.document.tbmenu = makeEl('div', 'tbmenu open'); }, (rt) => { rt.document.tbmenu = null; }],
    ['倍速菜单打开', (rt) => { rt.el('rateMenu').classList.remove('hidden'); }, (rt) => { rt.el('rateMenu').classList.add('hidden'); }],
    ['清晰度菜单打开', (rt) => { rt.el('qualityMenu').classList.remove('hidden'); }, (rt) => { rt.el('qualityMenu').classList.add('hidden'); }],
    ['INPUT 聚焦', (rt) => { rt.document.activeElement = makeEl('input'); }, (rt) => { rt.document.activeElement = null; }],
    ['TEXTAREA 聚焦', (rt) => { rt.document.activeElement = makeEl('textarea'); }, (rt) => { rt.document.activeElement = null; }],
    ['SELECT 聚焦', (rt) => { rt.document.activeElement = makeEl('select'); }, (rt) => { rt.document.activeElement = null; }],
    ['contentEditable 聚焦', (rt) => { rt.document.activeElement = Object.assign(makeEl('div'), { isContentEditable: true }); }, (rt) => { rt.document.activeElement = null; }],
    ['页面后台', (rt) => { rt.document.visibilityState = 'hidden'; }, (rt) => { rt.document.visibilityState = 'visible'; }],
  ];
  for (const [label, makeUnsafe, makeSafe] of cases) {
    const rt = makeSwRuntime({ controller: true });
    makeUnsafe(rt);
    rt.sw.dispatch('controllerchange');
    assert.equal(rt.ctx.appUpdate.ready, true, label + ': 应记录待更新');
    assert.equal(rt.el('swUpdateNotice').classList.contains('hidden'), true, label + ': 不安全状态不得展示打断性提示');
    assert.equal(rt.location.reloadCalls, 0, label + ': 不安全状态不得 reload');
    rt.ctx.flushAppUpdate();
    assert.equal(rt.el('swUpdateNotice').classList.contains('hidden'), true, label + ': flush 仍不安全时保持隐藏');
    assert.equal(rt.location.reloadCalls, 0);
    makeSafe(rt);
    rt.ctx.flushAppUpdate();
    assert.equal(rt.el('swUpdateNotice').classList.contains('hidden'), false, label + ': 解除后重新 flush 应显示提示');
    assert.equal(rt.location.reloadCalls, 0, label + ': 显示提示仍不得自动 reload');
  }
  // 稍后：隐藏且不 reload；同一版本重复通知不再弹出
  const rt = makeSwRuntime({ controller: true });
  rt.sw.dispatch('controllerchange');
  assert.equal(rt.el('swUpdateNotice').classList.contains('hidden'), false);
  rt.el('swUpdateLater').dispatch('click');
  assert.equal(rt.ctx.appUpdate.dismissed, true);
  assert.equal(rt.el('swUpdateNotice').classList.contains('hidden'), true, '稍后应隐藏提示');
  assert.equal(rt.location.reloadCalls, 0, '稍后不得 reload');
  rt.ctx.noteAppUpdateReady('controllerchange');
  rt.ctx.flushAppUpdate();
  assert.equal(rt.el('swUpdateNotice').classList.contains('hidden'), true, '已稍后的同一更新不应再次打扰');
  assert.equal(rt.location.reloadCalls, 0);
});

test('P3-2 SW：用户确认后若被播放/弹窗抢先则不立即刷新而是延后；关闭后 flush/点击调度只 reload 一次；可取消自动刷新', async () => {
  // 确认时播放器已不安全：不立即 reload，展示延后状态；关闭播放器后 flush 才 reload
  const rt = makeSwRuntime({ controller: true });
  rt.sw.dispatch('controllerchange');
  assert.equal(rt.el('swUpdateNotice').classList.contains('hidden'), false);
  rt.el('player').classList.remove('hidden');
  const applied = rt.ctx.applyAppUpdateNow();
  assert.equal(applied, false, '播放中确认不能立即刷新');
  assert.equal(rt.location.reloadCalls, 0);
  assert.equal(rt.ctx.appUpdate.confirmed, true);
  assert.equal(rt.ctx.appUpdate.deferred, true);
  assert.equal(rt.el('swUpdateNotice').classList.contains('hidden'), false, '已确认但延后时应告知用户');
  assert.ok(rt.el('swUpdateText').textContent.includes('结束后会自动刷新'));
  assert.equal(rt.el('swUpdateApply').classList.contains('hidden'), true);
  assert.equal(rt.el('swUpdateLater').textContent, '取消自动刷新');
  rt.ctx.flushAppUpdate();
  assert.equal(rt.location.reloadCalls, 0, '仍在播放不得刷新');
  rt.el('player').classList.add('hidden');
  rt.ctx.flushAppUpdate();
  assert.equal(rt.location.reloadCalls, 1, '安全后 flush 应执行一次刷新');
  rt.ctx.flushAppUpdate();
  assert.equal(rt.location.reloadCalls, 1, '刷新只执行一次');

  // 弹窗抢先：确认延后；关闭弹窗后的点击调度（setTimeout 0）触发一次 reload
  const rt2 = makeSwRuntime({ controller: true });
  rt2.sw.dispatch('controllerchange');
  rt2.document.openModals.push(makeEl('div', 'modal'));
  assert.equal(rt2.ctx.applyAppUpdateNow(), false);
  assert.equal(rt2.location.reloadCalls, 0);
  rt2.document.openModals.length = 0;
  rt2.document.dispatch('click');
  assert.equal(rt2.location.reloadCalls, 0, '点击后的 flush 应异步到事件处理完再执行');
  rt2.clock.advance(0);
  assert.equal(rt2.location.reloadCalls, 1, '弹窗关闭后应自动完成已确认的刷新');

  // 取消自动刷新：不 reload，之后 flush 也不 reload
  const rt3 = makeSwRuntime({ controller: true });
  rt3.sw.dispatch('controllerchange');
  rt3.el('player').classList.remove('hidden');
  rt3.ctx.applyAppUpdateNow();
  assert.equal(rt3.ctx.appUpdate.confirmed, true);
  rt3.el('swUpdateLater').dispatch('click');
  assert.equal(rt3.ctx.appUpdate.confirmed, false);
  assert.equal(rt3.ctx.appUpdate.dismissed, true);
  assert.equal(rt3.el('swUpdateNotice').classList.contains('hidden'), true);
  rt3.el('player').classList.add('hidden');
  rt3.ctx.flushAppUpdate();
  assert.equal(rt3.location.reloadCalls, 0, '取消自动刷新后关闭播放器不得 reload');

  // 安全时直接确认：reload 一次
  const rt4 = makeSwRuntime({ controller: true });
  rt4.sw.dispatch('controllerchange');
  assert.equal(rt4.ctx.applyAppUpdateNow(), true);
  assert.equal(rt4.location.reloadCalls, 1);
  assert.equal(rt4.ctx.applyAppUpdateNow(), false, 'applying 中再次确认无效');
  assert.equal(rt4.location.reloadCalls, 1);
});

test('P3-2 SW：前后台/focus 的 update 检查不打断；发现 waiting 或 installing→installed 仅提示（播放中延迟）', async () => {
  const rt = makeSwRuntime({ controller: true });
  rt.window.dispatch('load');
  await flush();
  assert.equal(rt.calls.register, 1);
  rt.reg.waiting = makeWorker('installed');
  rt.window.dispatch('focus');
  await flush();
  assert.ok(rt.calls.getRegistration >= 1, 'focus 应检查注册');
  assert.ok(rt.reg.updateCalls >= 1, 'focus 应调用 reg.update()');
  assert.equal(rt.location.reloadCalls, 0, 'update 检查不得刷新页面');
  assert.equal(rt.ctx.appUpdate.ready, true);
  assert.equal(rt.ctx.appUpdate.reason, 'sw-waiting');
  assert.equal(rt.el('swUpdateNotice').classList.contains('hidden'), false);

  // installing→installed：提示；播放中隐藏等待
  const rt2 = makeSwRuntime({ controller: true });
  const worker = makeWorker('installing');
  rt2.reg.installing = worker;
  rt2.el('player').classList.remove('hidden');
  rt2.document.dispatch('visibilitychange');
  await flush();
  assert.ok(rt2.calls.getRegistration >= 1, '回到前台应检查注册');
  assert.equal(rt2.location.reloadCalls, 0);
  worker.setState('installed');
  assert.equal(rt2.ctx.appUpdate.ready, true, '新 worker 装好应记录待更新');
  assert.equal(rt2.el('swUpdateNotice').classList.contains('hidden'), true, '播放中不展示提示');
  assert.equal(rt2.location.reloadCalls, 0);
  rt2.el('player').classList.add('hidden');
  rt2.ctx.flushAppUpdate();
  assert.equal(rt2.el('swUpdateNotice').classList.contains('hidden'), false, '播放结束后显示提示');
  assert.equal(rt2.location.reloadCalls, 0);
  // 后台不触发 update 检查
  const before = rt2.calls.getRegistration;
  rt2.document.visibilityState = 'hidden';
  rt2.document.dispatch('visibilitychange');
  await flush();
  assert.equal(rt2.calls.getRegistration, before, '后台 visibilitychange 不应发起 update 检查');
});

function makeVersionRuntime({ version = '0.18.0', server = '0.18.0', fail = false } = {}) {
  const app = read(APP);
  const code = extractCheckVersion(app);
  const calls = { fetch: [], notes: [], reloads: 0, applied: [] };
  const ctx = {
    console, Date, Promise,
    document: { visibilityState: 'visible' },
    state: { serverVersion: server },
    location: { reload() { calls.reloads += 1; } },
    noteAppUpdateReady: (reason) => calls.notes.push(reason),
    applyVersion: (v) => calls.applied.push(v),
    fetch: (url, opts) => { calls.fetch.push({ url, opts }); return fail ? Promise.reject(new Error('offline')) : Promise.resolve({ json: () => Promise.resolve({ version }) }); },
    versionCheckAt: 0,
    versionChecking: false,
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx, { filename: 'web/app.js#checkVersion' });
  return { ctx, calls };
}

test('P3-2 版本探测：/health 版本变化只发待刷新通知，不直接 location.reload；同版本/首次/失败行为不变', async () => {
  let rt = makeVersionRuntime({ version: '0.19.0', server: '0.18.0' });
  rt.ctx.checkVersionAndReload();
  await flush();
  assert.equal(rt.calls.fetch.length, 1);
  assert.equal(rt.calls.fetch[0].url, '/health');
  assert.equal(rt.calls.reloads, 0, '服务端版本变化不得直接 reload');
  assert.equal(JSON.stringify(rt.calls.notes), JSON.stringify(['version']), '版本变化应交给应用更新提示控制器');
  assert.equal(rt.ctx.versionChecking, false, '检查完成后应复位 checking');
  // 同版本：只更新展示版本
  rt = makeVersionRuntime({ version: '0.18.0', server: '0.18.0' });
  rt.ctx.checkVersionAndReload();
  await flush();
  assert.equal(rt.calls.reloads, 0);
  assert.equal(rt.calls.notes.length, 0);
  assert.equal(JSON.stringify(rt.calls.applied), JSON.stringify(['0.18.0']));
  // 首次：记录版本，不提示不刷新
  rt = makeVersionRuntime({ version: '0.18.0', server: '' });
  rt.ctx.checkVersionAndReload();
  await flush();
  assert.equal(rt.calls.reloads, 0);
  assert.equal(rt.calls.notes.length, 0);
  assert.equal(JSON.stringify(rt.calls.applied), JSON.stringify(['0.18.0']));
  // 请求失败：静默并复位 checking
  rt = makeVersionRuntime({ fail: true });
  rt.ctx.checkVersionAndReload();
  await flush();
  assert.equal(rt.calls.reloads, 0);
  assert.equal(rt.calls.notes.length, 0);
  assert.equal(rt.ctx.versionChecking, false);
});

test('P3-2 SW：源码静态检查——控制器不直接 reload，提示可被用户操作，SW 缓存策略未改敏感媒体', () => {
  const app = read(APP);
  const swBlock = between(app, '// PWA：注册 service worker', '// 版本探测：PWA');
  assert.ok(!/if\s*\(\s*hadSwController\s*\)\s*location\.reload\s*\(/.test(app), '旧的 controllerchange 直接 reload 必须移除');
  assert.ok(!/if\s*\(\s*state\.serverVersion\s*!==\s*v\s*\)\s*\{\s*location\.reload\s*\(/.test(app), '版本探测不得直接 reload');
  assert.ok(swBlock.includes("noteAppUpdateReady('controllerchange')"));
  assert.ok(swBlock.includes('appUpdateCanReload') && swBlock.includes('applyAppUpdateNow') && swBlock.includes('dismissAppUpdate'));
  const swjs = read(SW);
  assert.ok(swjs.includes("req.method !== 'GET'"), 'sw.js 仍应只处理 GET');
  assert.ok(swjs.includes("url.pathname.indexOf('/api/') === 0") && (swjs.includes("url.pathname === '/health'") || swjs.includes("startsWith('/health')")), 'sw.js 仍应排除 /api 与 /health，不缓存动态/媒体接口');
  assert.ok(!/controllerchange/.test(swjs), 'sw.js 不应包含 controllerchange 直接刷新逻辑');
});

// TESTS_INSERT

async function main() {
  console.log('P2 frontend regression target=' + ROOT);
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log('PASS ' + t.name);
    } catch (e) {
      failed += 1;
      const msg = String((e && e.stack) || e).split('\n').slice(0, 4).join(' | ');
      console.log('FAIL ' + t.name + ' :: ' + msg);
    }
  }
  console.log('SUMMARY total=' + tests.length + ' pass=' + (tests.length - failed) + ' fail=' + failed);
  process.exitCode = failed ? 1 : 0;
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
