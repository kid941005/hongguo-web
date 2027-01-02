// P28 可选 Anime4K WebGPU 超分（客户端）回归：无浏览器、无联网、无真实 GPU。
// 覆盖：vendor MIT 许可与第三方说明、index.html 画布/控件/脚本顺序、app.js 接线、
// enhance.js 顶层零副作用与导出契约、Session 生命周期/清理/错误路径/按需加载、
// initUI 能力检测/默认关闭/持久化白名单/sticky 菜单、sw.js 白名单与运行时缓存。
// 运行：node server/tests/p28-superres.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(process.env.HONGGUO_TEST_APP_ROOT || path.join(HERE, '..', '..'));
const WEB_DIR = path.join(APP_ROOT, 'web');
const readWeb = (name) => fs.readFileSync(path.join(WEB_DIR, name), 'utf8');
const INDEX = readWeb('index.html');
const APP = readWeb('app.js');
const ENHANCE = readWeb('enhance.js');
const SW_SRC = readWeb('sw.js');
const STYLE = readWeb('style.css');
const VENDOR_DIR = path.join(WEB_DIR, 'vendor', 'anime4k-webgpu');
const VENDOR_INDEX = path.join(VENDOR_DIR, 'index.js');
const VENDOR_LICENSE = path.join(VENDOR_DIR, 'LICENSE.md');
const THIRD_PARTY = path.join(APP_ROOT, 'THIRD-PARTY-NOTICES.md');
const MODES = ['ModeA', 'ModeB', 'ModeC', 'ModeAA', 'ModeBB', 'ModeCA'];
const SCALES = [1.5, 2, 3, 4];
const LIB_URL = '/vendor/anime4k-webgpu/index.js';

let assertions = 0;
function eq(actual, expected, message) { assertions += 1; assert.deepEqual(actual, expected, message); }
function ok(value, message) { assertions += 1; assert.ok(value, message); }
const plain = (x) => JSON.parse(JSON.stringify(x));
const tick = () => new Promise((resolve) => setImmediate(resolve));
const flush = async (n = 6) => { for (let i = 0; i < n; i += 1) await tick(); };
async function rejection(promise) { try { await promise; } catch (error) { return error; } return null; }

const failures = [];
let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('PASS ' + name);
  } catch (error) {
    failures.push(name + ': ' + String((error && error.stack) || error));
    console.log('FAIL ' + name + ': ' + String((error && error.message) || error));
  }
}

function tagText(html, id) {
  const idx = html.indexOf('id="' + id + '"');
  if (idx < 0) return '';
  const open = html.lastIndexOf('<', idx);
  const close = html.indexOf('>', idx);
  return html.slice(open, close + 1);
}
function stripTags(s) { return String(s).replace(/<[^>]*>/g, '').trim(); }
function sliceBetween(src, start, end) {
  const a = src.indexOf(start);
  const b = a < 0 ? -1 : src.indexOf(end, a + start.length);
  assert.ok(a !== -1 && b > a, '缺少锚点: ' + start + ' .. ' + end);
  return src.slice(a, b);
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
function matchesSimple(el, sel) {
  sel = String(sel).trim();
  if (!sel) return false;
  const re = /([a-zA-Z][a-zA-Z0-9-]*)|\.([a-zA-Z0-9_-]+)|\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]|#([a-zA-Z0-9_-]+)/g;
  let m; let consumed = 0;
  while ((m = re.exec(sel))) {
    consumed += m[0].length;
    if (m[1] !== undefined) { if (el.tagName !== m[1].toUpperCase()) return false; }
    else if (m[2] !== undefined) { if (!el.classList.contains(m[2])) return false; }
    else if (m[3] !== undefined) {
      const v = el.getAttribute(m[3]);
      if (m[4] !== undefined) { if (v !== m[4]) return false; }
      else if (v === null) return false;
    } else if (m[5] !== undefined) { if (el.id !== m[5]) return false; }
  }
  return consumed === sel.length;
}
function makeNode(tag, doc) {
  const listeners = new Map();
  const attrs = new Map();
  const el = {
    tagName: String(tag).toUpperCase(), nodeType: 1, ownerDocument: doc, parentNode: null, children: [],
    id: '', style: {}, dataset: {}, _text: '', _title: '',
    classList: makeClassList(''),
    get textContent() { return el._text; },
    set textContent(v) { el._text = String(v); },
    get title() { return el._title; },
    set title(v) { el._title = String(v); },
    get className() { return el.classList.toString(); },
    set className(v) { el.classList = makeClassList(String(v)); },
    setAttribute(k, v) { k = String(k); v = String(v); attrs.set(k, v); if (k === 'class') el.className = v; },
    getAttribute(k) { k = String(k); if (attrs.has(k)) return attrs.get(k); if (k === 'class') return el.className; return null; },
    hasAttribute(k) { return attrs.has(String(k)) || (String(k) === 'class' && el.className !== ''); },
    removeAttribute(k) { attrs.delete(String(k)); if (String(k) === 'class') el.className = ''; },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    removeEventListener(type, fn) { const a = listeners.get(type) || []; const i = a.indexOf(fn); if (i !== -1) a.splice(i, 1); },
    listenerCount(type) { return (listeners.get(type) || []).length; },
    closest(sel) {
      const parts = String(sel).split(',');
      let p = el;
      while (p) { if (parts.some((part) => matchesSimple(p, part.trim()))) return p; p = p.parentNode; }
      return null;
    },
    focus() { if (el.ownerDocument) el.ownerDocument.activeElement = el; },
    click() { return el.dispatch('click', { target: el, currentTarget: el }); },
    dispatch(type, init) {
      const ev = Object.assign({
        type, target: el, currentTarget: el, defaultPrevented: false, propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; },
        stopImmediatePropagation() { this.propagationStopped = true; },
      }, init || {});
      for (const fn of (listeners.get(type) || []).slice()) fn.call(el, ev);
      return ev;
    },
    appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = el; el.children.push(c); return c; },
    removeChild(c) { const i = el.children.indexOf(c); if (i !== -1) { el.children.splice(i, 1); c.parentNode = null; } return c; },
    contains(n) { let p = n; while (p) { if (p === el) return true; p = p.parentNode; } return false; },
    querySelectorAll(sel) { const out = []; const walk = (n) => { for (const c of n.children) { if (matchesSimple(c, sel)) out.push(c); walk(c); } }; walk(el); return out; },
    querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
  };
  return el;
}
function makeDoc() {
  const docListeners = new Map();
  const doc = {
    _byId: new Map(),
    createElement(tag) { return makeNode(tag, doc); },
    getElementById(id) { return doc._byId.get(id) || null; },
    register(el) { if (el.id) doc._byId.set(el.id, el); return el; },
    addEventListener(type, fn) { if (!docListeners.has(type)) docListeners.set(type, []); docListeners.get(type).push(fn); },
    removeEventListener(type, fn) { const a = docListeners.get(type) || []; const i = a.indexOf(fn); if (i !== -1) a.splice(i, 1); },
    dispatch(type, init) {
      const ev = Object.assign({ type, target: null, defaultPrevented: false, propagationStopped: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.propagationStopped = true; } }, init || {});
      for (const fn of (docListeners.get(type) || []).slice()) fn.call(doc, ev);
      return ev;
    },
    listenerCount(type) { return (docListeners.get(type) || []).length; },
  };
  doc.body = makeNode('body', doc);
  doc.head = makeNode('head', doc);
  doc.documentElement = makeNode('html', doc);
  return doc;
}
function applyVideoState(video, state) {
  state = state || {};
  video.videoWidth = state.w === undefined ? 1920 : state.w;
  video.videoHeight = state.h === undefined ? 1080 : state.h;
  video.readyState = state.readyState === undefined ? 4 : state.readyState;
  video.paused = false;
  if (state.rvfc !== false) {
    video._frameCbs = new Map(); video._frameSeq = 0; video._cancelCount = 0;
    video.requestVideoFrameCallback = (cb) => { const id = ++video._frameSeq; video._frameCbs.set(id, cb); return id; };
    video.cancelVideoFrameCallback = (id) => { video._cancelCount += 1; return video._frameCbs.delete(id); };
    video.fireFrame = (now) => { const list = [...video._frameCbs.entries()]; video._frameCbs.clear(); for (const entry of list) entry[1](now === undefined ? 16 : now); };
  } else {
    delete video.requestVideoFrameCallback;
    delete video.cancelVideoFrameCallback;
  }
  return video;
}
function makeSrDom(opts) {
  opts = opts || {};
  const doc = makeDoc();
  const mk = (tag, id, cls) => { const el = doc.createElement(tag); if (id) el.id = id; if (cls) el.className = cls; if (id) doc.register(el); return el; };
  const player = mk('div', 'player', opts.playerOpen ? 'player' : 'player hidden');
  const stage = mk('div', 'pStage', 'p-stage');
  const video = mk('video', 'video', '');
  applyVideoState(video, opts.video || {});
  const canvas = mk('canvas', 'videoSr', 'sr-canvas hidden');
  canvas.width = 300; canvas.height = 150;
  const ctx = opts.canvasContext || null;
  canvas.getContext = (type) => { canvas._ctxType = type; return ctx; };
  stage.appendChild(video); stage.appendChild(canvas);
  const ui = mk('div', '', 'p-ui');
  const wrap = mk('div', 'srWrap', 'srwrap hidden');
  const btn = mk('button', 'btnSuperRes', 'p-pill sr-btn');
  btn.setAttribute('aria-haspopup', 'dialog'); btn.setAttribute('aria-controls', 'srMenu'); btn.setAttribute('aria-expanded', 'false'); btn.setAttribute('aria-pressed', 'false');
  const label = mk('span', 'srLabel', ''); label.textContent = '超分';
  btn.appendChild(label);
  const menu = mk('div', 'srMenu', 'p-menu sr-menu hidden'); menu.setAttribute('role', 'dialog');
  const toggle = mk('button', 'srToggle', 'sr-toggle'); toggle.setAttribute('aria-pressed', 'false'); toggle.textContent = '已关闭';
  menu.appendChild(toggle);
  const modes = MODES.map((v) => { const b = mk('button', '', 'sr-opt'); b.setAttribute('data-sr-mode', v); b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', 'false'); b.textContent = v; menu.appendChild(b); return b; });
  const scales = SCALES.map((v) => { const b = mk('button', '', 'sr-opt'); b.setAttribute('data-sr-scale', String(v)); b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', 'false'); b.textContent = String(v) + '×'; menu.appendChild(b); return b; });
  const hint = mk('div', 'srHint', 'sr-hint'); hint.textContent = '关闭';
  menu.appendChild(hint);
  wrap.appendChild(btn); wrap.appendChild(menu); ui.appendChild(wrap); player.appendChild(stage); player.appendChild(ui); doc.body.appendChild(player);
  return { doc, player, stage, video, canvas, ui, wrap, btn, label, menu, toggle, modes, scales, hint };
}

function makeMutationObserverClass(observers) {
  return class FakeMutationObserver {
    constructor(cb) { this.cb = cb; this.target = null; this.options = null; observers.push(this); }
    observe(target, options) { this.target = target; this.options = options; }
    disconnect() { this.disconnected = true; }
    trigger() { this.cb([], this); }
  };
}

function makeClock() {
  let seq = 0; const timers = new Map();
  return {
    setTimeout(fn) { const id = ++seq; timers.set(id, fn); return id; },
    clearTimeout(id) { timers.delete(id); },
    pending() { return timers.size; },
    runAll() { const list = [...timers.entries()]; timers.clear(); for (const entry of list) entry[1](); },
  };
}

// ---------- 假 WebGPU / 假 anime4k 库 ----------
function makeGpuEnv(opts) {
  opts = opts || {};
  const calls = {
    adapters: [], deviceRequests: 0, configure: [], unconfigure: 0, destroy: 0,
    copies: [], submits: [], shaders: [], renderPipelines: [], bindGroups: [], textures: [], createdTextures: [],
    samplers: [], encoders: [], devices: [], draws: [], formatCalls: 0, deviceListeners: {},
  };
  let lostResolve = null;
  let deviceResolve = null;
  const lostPromise = new Promise((resolve) => { lostResolve = resolve; });
  const limits = { maxTextureDimension2D: opts.limit === undefined ? 8192 : opts.limit };
  const deviceListeners = new Map();
  let submitError = null;
  let copyError = null;
  let onCopy = opts.onCopy || null;
  function makeDevice() {
    const d = {
      limits,
      queue: {
        copyExternalImageToTexture(source, destination, size) {
          calls.copies.push({ source, destination, size });
          if (onCopy) onCopy({ source, destination, size });
          if (copyError) { const e = copyError; copyError = null; throw e; }
        },
        submit(list) { calls.submits.push(list); if (submitError) throw submitError; },
      },
      createTexture(desc) { calls.textures.push(desc); const tex = { desc, createView() { return { viewOf: desc.label || 'texture' }; } }; calls.createdTextures.push(tex); return tex; },
      createBindGroupLayout(desc) { return { desc }; },
      createPipelineLayout(desc) { return { desc }; },
      createShaderModule(desc) { calls.shaders.push(desc); return { desc }; },
      createRenderPipeline(desc) { calls.renderPipelines.push(desc); return { desc }; },
      createBindGroup(desc) { calls.bindGroups.push(desc); return { desc }; },
      createSampler(desc) { calls.samplers.push(desc); return { desc }; },
      createCommandEncoder(desc) {
        const encoder = { desc, passes: [], finish() { encoder.finished = true; return { encoder }; }, beginRenderPass(passDesc) {
          const pass = { desc: passDesc, ops: [], setPipeline(p) { pass.ops.push(['pipeline', p]); }, setBindGroup(i, b) { pass.ops.push(['bindGroup', i, b]); }, draw(n) { pass.ops.push(['draw', n]); calls.draws.push(n); }, end() { pass.ended = true; } };
          encoder.passes.push(pass); return pass;
        } };
        calls.encoders.push(encoder); return encoder;
      },
      addEventListener(type, fn) { if (!deviceListeners.has(type)) deviceListeners.set(type, []); deviceListeners.get(type).push(fn); calls.deviceListeners[type] = (calls.deviceListeners[type] || 0) + 1; },
      removeEventListener() {},
      destroy() { calls.destroy += 1; },
    };
    if (!opts.noLostPromise) d.lost = lostPromise;
    calls.devices.push(d);
    return d;
  }
  const adapter = {
    requestDevice() {
      calls.deviceRequests += 1;
      if (opts.deviceDeferred) return new Promise((resolve) => { deviceResolve = () => resolve(makeDevice()); });
      if (opts.requestDeviceError) return Promise.reject(opts.requestDeviceError);
      return Promise.resolve(makeDevice());
    },
  };
  let adapterIndex = 0;
  const gpu = {
    requestAdapter(arg) {
      calls.adapters.push(arg === undefined ? null : arg);
      adapterIndex += 1;
      if (opts.adapterNull) return Promise.resolve(null);
      if (opts.adapterNullOnce && adapterIndex === 1) return Promise.resolve(null);
      if (opts.adapterError) return Promise.reject(opts.adapterError);
      return Promise.resolve(adapter);
    },
    getPreferredCanvasFormat() { calls.formatCalls += 1; return opts.format || 'bgra8unorm'; },
  };
  const makeCanvasCtx = () => ({
    configure(desc) { calls.configure.push(desc); },
    unconfigure() { calls.unconfigure += 1; },
    getCurrentTexture() { return { createView() { return { current: true }; } }; },
  });
  return {
    gpu, calls, adapter, makeCanvasCtx,
    lose(info) { if (lostResolve) lostResolve(info); },
    emitUncaptured(error) { for (const fn of (deviceListeners.get('uncapturederror') || []).slice()) fn({ error }); },
    setSubmitError(e) { submitError = e; },
    setCopyError(e) { copyError = e; },
    setOnCopy(fn) { onCopy = fn; },
    resolveDevice() { if (deviceResolve) { const fn = deviceResolve; deviceResolve = null; fn(); } },
  };
}

function makeFakeLib(opts) {
  opts = opts || {};
  const calls = { modes: [], passes: 0, outputViews: 0 };
  const lib = {};
  for (const mode of MODES) {
    if (opts.omit === mode) continue;
    lib[mode] = function FakeMode(config) {
      calls.modes.push({ mode, config });
      if (opts.modeThrows) throw new Error('preset init failed');
      this.pass = function () { calls.passes += 1; };
      this.getOutputTexture = function () { calls.outputViews += 1; return { createView() { return { view: 'preset-output' }; } }; };
    };
  }
  if (opts.badPreset) lib.ModeA = function () { return { pass: 'not-a-function' }; };
  return { lib, calls };
}

function makeEnhanceSandbox(opts) {
  opts = opts || {};
  const dom = opts.dom || makeSrDom(opts.domOpts || {});
  const store = opts.store || new Map();
  const defaultStorage = {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
  };
  const localStorage = opts.localStorage !== undefined ? opts.localStorage : defaultStorage;
  const observers = [];
  const rafCalls = []; const cancelRafCalls = [];
  const sandbox = {
    console,
    document: dom.doc,
    navigator: opts.navigator !== undefined ? opts.navigator : (opts.gpu ? { gpu: opts.gpu } : undefined),
    isSecureContext: opts.secure !== false,
    setTimeout: opts.setTimeout || ((fn) => setTimeout(fn, 0)),
    clearTimeout: opts.clearTimeout || ((id) => clearTimeout(id)),
    MutationObserver: opts.MutationObserver || makeMutationObserverClass(observers),
    createImageBitmap: opts.createImageBitmap || (async () => ({ close() {} })),
    GPUTextureUsage: { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 },
    GPUShaderStage: { FRAGMENT: 2 },
    requestAnimationFrame: opts.requestAnimationFrame || ((cb) => { rafCalls.push(cb); return rafCalls.length; }),
    cancelAnimationFrame: opts.cancelAnimationFrame || ((id) => { cancelRafCalls.push(id); }),
  };
  if (opts.localStorageGetterThrows) Object.defineProperty(sandbox, 'localStorage', { configurable: true, get() { throw new Error('storage blocked'); } });
  else sandbox.localStorage = localStorage;
  vm.createContext(sandbox);
  sandbox.window = sandbox;
  if (opts.lib) sandbox['anime4k-webgpu'] = opts.lib;
  vm.runInContext(ENHANCE, sandbox, { filename: 'enhance.js' });
  return { sandbox, dom, store, HG: sandbox.HGSuperRes, observers, rafCalls, cancelRafCalls };
}

function makeSessionEnv(opts) {
  opts = opts || {};
  const gpuEnv = opts.gpuEnv || makeGpuEnv(opts.gpuOpts || {});
  const libPack = opts.libPack || makeFakeLib(opts.libOpts || {});
  const ctx = opts.noCtx ? null : gpuEnv.makeCanvasCtx();
  const dom = makeSrDom({ video: opts.video || {}, canvasContext: ctx, playerOpen: true });
  const env = makeEnhanceSandbox({
    dom,
    gpu: opts.noGpu ? undefined : gpuEnv.gpu,
    navigator: opts.navigator,
    lib: opts.noLib ? undefined : libPack.lib,
    setTimeout: opts.setTimeout, clearTimeout: opts.clearTimeout,
    createImageBitmap: opts.createImageBitmap,
    requestAnimationFrame: opts.requestAnimationFrame, cancelAnimationFrame: opts.cancelAnimationFrame,
  });
  return Object.assign(env, { gpuEnv, libPack, ctx });
}

function setupUi(opts) {
  opts = opts || {};
  const gpuEnv = opts.gpuEnv || makeGpuEnv(opts.gpuOpts || {});
  const libPack = opts.libPack || makeFakeLib(opts.libOpts || {});
  const ctx = gpuEnv.makeCanvasCtx();
  const dom = opts.dom || makeSrDom({ playerOpen: opts.playerOpen === true, video: opts.video || {}, canvasContext: opts.noCtx ? null : ctx });
  const env = makeEnhanceSandbox({
    dom,
    gpu: opts.noGpu ? undefined : gpuEnv.gpu,
    navigator: opts.navigator,
    secure: opts.secure !== false,
    lib: opts.noLib ? undefined : libPack.lib,
    store: opts.store,
    localStorage: opts.localStorage,
    localStorageGetterThrows: opts.localStorageGetterThrows,
  });
  const notify = []; const menuCalls = [];
  const api = env.HG.initUI({ notify: (m) => notify.push(String(m)), onMenuChange: (open) => menuCalls.push(open) });
  return Object.assign(env, { gpuEnv, libPack, ctx, dom, api, notify, menuCalls });
}

// =====================================================================
// P28-01 vendor / MIT 许可 / 第三方说明
// =====================================================================
await test('P28-01 vendor 发行包与 MIT 许可、第三方说明保留', () => {
  ok(fs.existsSync(VENDOR_INDEX) && fs.statSync(VENDOR_INDEX).isFile(), '缺少 web/vendor/anime4k-webgpu/index.js');
  ok(fs.existsSync(VENDOR_LICENSE) && fs.statSync(VENDOR_LICENSE).isFile(), '缺少 web/vendor/anime4k-webgpu/LICENSE.md');
  ok(fs.statSync(VENDOR_INDEX).size > 1000000, 'vendor 库应是完整发行包而不是占位文件');
  const license = fs.readFileSync(VENDOR_LICENSE, 'utf8');
  ok(/Copyright \(c\) \d{4}/.test(license), 'LICENSE.md 应保留版权行');
  ok(license.includes('Permission is hereby granted, free of charge'), 'LICENSE.md 应为 MIT 授权正文');
  ok(license.includes('THE SOFTWARE IS PROVIDED "AS IS"'), 'LICENSE.md 应含 MIT 免责声明');
  ok(!/GNU General Public|Creative Commons|Attribution-NonCommercial|Apache License/i.test(license), 'LICENSE.md 不应是 GPL/CC/Apache 文本');
  const vendorSrc = fs.readFileSync(VENDOR_INDEX, 'utf8');
  ok(vendorSrc.includes('anime4k-webgpu'), 'vendor 库应暴露 anime4k-webgpu UMD 全局');
  for (const m of MODES) ok(vendorSrc.includes(m), 'vendor 库应包含算法 ' + m);
  ok(!/moontv|creativecommons|CC BY-NC/i.test(vendorSrc), 'vendor 库不应含 MoonTVPlus/CC 署名或代码标记');
  const header = ENHANCE.slice(0, ENHANCE.indexOf('(function'));
  ok(header.includes('Anime4K-WebGPU') && header.includes('anime4k-webgpu@1.0.0') && /\bMIT\b/.test(header), 'enhance.js 头注释应保留 Anime4K-WebGPU / anime4k-webgpu@1.0.0 / MIT 来源');
  ok(/不包含[^\n]*MoonTVPlus/.test(header) && /CC BY-NC-SA 4\.0/.test(header), 'enhance.js 头注释应声明不包含 MoonTVPlus 的 CC BY-NC-SA 代码');
  eq((ENHANCE.match(/MoonTVPlus/g) || []).length, 1, 'MoonTVPlus 只应出现在排除声明里');
  ok(!/CC BY-NC-SA|Creative Commons|moontv/i.test(ENHANCE.replace(header, '')), 'enhance.js 正文不应含 CC 代码或错误署名');
  const notices = fs.readFileSync(THIRD_PARTY, 'utf8');
  ok(notices.includes('Anime4K-WebGPU'), 'THIRD-PARTY-NOTICES.md 应列出 Anime4K-WebGPU');
  ok(notices.includes('anime4k-webgpu@1.0.0'), 'THIRD-PARTY-NOTICES.md 应标注 anime4k-webgpu@1.0.0');
  ok(notices.includes('web/vendor/anime4k-webgpu/'), 'THIRD-PARTY-NOTICES.md 应标注 vendor 目录');
  ok(notices.includes('web/vendor/anime4k-webgpu/LICENSE.md') || /同目录\s*`?LICENSE\.md`?/.test(notices), 'THIRD-PARTY-NOTICES.md 应指向 LICENSE.md');
  ok(/MIT/.test(notices) && /独立[^\n]{0,10}(适配|编写|实现)|适配层/.test(notices), 'THIRD-PARTY-NOTICES.md 应说明 MIT 与独立适配关系');
  ok(notices.includes('web/enhance.js'), 'THIRD-PARTY-NOTICES.md 应说明 web/enhance.js 适配层');
});

// =====================================================================
// P28-02 index.html 静态契约
// =====================================================================
await test('P28-02 index.html：画布在 video 之后、超分控件/六模式/四倍数/脚本顺序/不插帧说明', () => {
  const videoIdx = INDEX.indexOf('<video id="video"');
  const videoClose = INDEX.indexOf('</video>', videoIdx);
  const canvasIdx = INDEX.indexOf('<canvas id="videoSr"');
  ok(videoIdx !== -1 && videoClose > videoIdx, 'index.html 应有 #video');
  ok(canvasIdx > videoClose, '#videoSr 必须位于 video 之后');
  const pUiIdx = INDEX.indexOf('<div class="p-ui">', videoClose);
  ok(pUiIdx > canvasIdx, '画布应叠在 video 与 .p-ui 之间');
  const canvasTag = tagText(INDEX, 'videoSr');
  ok(/\bsr-canvas\b/.test(canvasTag) && /\bhidden\b/.test(canvasTag) && /aria-hidden="true"/.test(canvasTag), '#videoSr 初始应为隐藏的 sr-canvas 叠层');
  for (const id of ['video', 'videoSr', 'pStage', 'srWrap', 'btnSuperRes', 'srLabel', 'srMenu', 'srToggle', 'srHint']) {
    eq((INDEX.match(new RegExp('id="' + id + '"', 'g')) || []).length, 1, 'index.html 应恰好有一个 #' + id);
  }
  const wrapTag = tagText(INDEX, 'srWrap'); const menuTag = tagText(INDEX, 'srMenu'); const btnTag = tagText(INDEX, 'btnSuperRes');
  ok(/\bhidden\b/.test(wrapTag) && /\bhidden\b/.test(menuTag), 'srWrap/srMenu 初始应隐藏');
  ok(/aria-haspopup="dialog"/.test(btnTag) && /aria-controls="srMenu"/.test(btnTag) && /aria-expanded="false"/.test(btnTag) && /aria-pressed="false"/.test(btnTag), '超分按钮应带菜单/开关 ARIA 契约');
  ok(/role="dialog"/.test(menuTag), 'srMenu 应为 dialog');
  const modeMatches = [...INDEX.matchAll(/<button\b[^>]*\bdata-sr-mode="([^"]+)"[^>]*>([\s\S]*?)<\/button>/g)];
  eq(modeMatches.map((m) => m[1]), MODES, '六种算法预设应与 enhance.js MODES 一致');
  for (const m of modeMatches) ok(stripTags(m[2]).length > 0, '模式按钮应有可见文字: ' + m[1]);
  const scaleMatches = [...INDEX.matchAll(/<button\b[^>]*\bdata-sr-scale="([^"]+)"[^>]*>([\s\S]*?)<\/button>/g)];
  eq(scaleMatches.map((m) => Number(m[1])), [1.5, 2, 3, 4], '放大倍数选项应与 enhance.js SCALES 一致');
  for (const m of scaleMatches) ok(stripTags(m[2]).includes(m[1]), '倍数按钮文字应显示数值: ' + m[1]);
  const scripts = [...INDEX.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]);
  ok(scripts.includes('/enhance.js') && scripts.includes('/app.js'), 'index.html 应加载 enhance.js 与 app.js');
  ok(scripts.indexOf('/enhance.js') < scripts.indexOf('/app.js'), 'enhance.js 必须在 app.js 之前加载');
  ok(scripts.indexOf('/vendor/hls.light.min.js') < scripts.indexOf('/enhance.js'), 'hls.js 应在 enhance.js 之前');
  ok(!INDEX.includes('anime4k-webgpu/index.js'), 'index.html 不应直接引用大库（按需加载）');
  const hintMatch = INDEX.match(/<div id="srHint"[^>]*>([\s\S]*?)<\/div>/);
  ok(hintMatch && hintMatch[1].includes('不插帧') && hintMatch[1].includes('帧率'), 'srHint 初始文案应说明不插帧、不改变帧率');
  const descMatch = INDEX.match(/<p class="sr-desc">([\s\S]*?)<\/p>/);
  ok(descMatch && /不补帧/.test(descMatch[1]) && /不改变[^<]*帧率/.test(descMatch[1]), 'sr-desc 应说明不补帧、不改变帧率');
  ok(/title="[^"]*不补帧[^"]*"/.test(btnTag) && /title="[^"]*不改变帧率[^"]*"/.test(btnTag), '超分按钮 title 应说明不补帧、不改变帧率');
  ok(ENHANCE.includes('不补帧') && ENHANCE.includes('不插帧'), 'enhance.js 文案也应保留不补帧/不插帧说明');
  const canvasRule = STYLE.match(/\.sr-canvas\{([^}]*)\}/);
  ok(canvasRule && /position:\s*absolute/.test(canvasRule[1]) && /inset:\s*0/.test(canvasRule[1]) && /width:\s*100%/.test(canvasRule[1]) && /height:\s*100%/.test(canvasRule[1]), '画布应绝对定位铺满视频区域');
  ok(canvasRule && /pointer-events:\s*none/.test(canvasRule[1]) && /object-fit:\s*contain/.test(canvasRule[1]), '画布应不拦截点击并保持比例');
  ok(STYLE.includes('#video.sr-source{opacity:0}'), '原 video 在超分开启时应隐藏画面');
});

// =====================================================================
// P28-03 app.js 接线
// =====================================================================
await test('P28-03 app.js 接线：initUI 只初始化一次并传入回调，closePlayer 清理超分会话', () => {
  const initCalls = APP.match(/window\.HGSuperRes\.initUI\s*\(/g) || [];
  eq(initCalls.length, 1, 'app.js 只应初始化一次超分 UI');
  ok(/if\s*\(\s*window\.HGSuperRes\s*&&\s*typeof\s+window\.HGSuperRes\.initUI\s*===\s*['"]function['"]\s*\)\s*window\.HGSuperRes\.initUI\s*\(\s*\{/.test(APP), 'initUI 调用必须先用 window.HGSuperRes 存在性保护');
  const initBlock = sliceBetween(APP, 'window.HGSuperRes.initUI({', '\n  });');
  ok(/notify\s*:\s*toast/.test(initBlock), 'initUI 应传入 notify: toast');
  ok(/onMenuChange\s*:\s*function\s*\(\s*open\s*\)/.test(initBlock), 'initUI 应传入 onMenuChange 回调');
  ok(initBlock.includes('wakePlayerUi(true)') && initBlock.includes('releasePlayerUi()'), '菜单开合应调用 wakePlayerUi(true)/releasePlayerUi()');
  ok(/if\s*\(\s*open\s*\)\s*\{[\s\S]*closeRateMenu\(\);[\s\S]*closeQualityMenu\(\);[\s\S]*closeSleepMenu\(\);[\s\S]*closeEpisodePanel\(\);[\s\S]*wakePlayerUi\(true\);/.test(initBlock), '打开超分菜单时先关闭其他设置浮层并保持控制层 sticky');
  ok(/\}\s*else\s+releasePlayerUi\(\);/.test(initBlock), '仅菜单关闭时释放控制层 sticky');
  ok(/function wakePlayerUi\s*\(/.test(APP) && /function releasePlayerUi\s*\(/.test(APP), '宿主播放器应提供 wakePlayerUi/releasePlayerUi');
  const closeBlock = sliceBetween(APP, '  function closePlayer() {', '  function prevEpisode() {');
  ok(/if\s*\(\s*window\.HGSuperResUI\s*\)\s*window\.HGSuperResUI\.onPlayerClose\s*\(\s*\)\s*;/.test(closeBlock), 'closePlayer 必须在存在 HGSuperResUI 时调用 onPlayerClose()');
  eq((APP.match(/HGSuperResUI\.onPlayerClose\s*\(/g) || []).length, 1, 'onPlayerClose 只应在 closePlayer 中调用一次');
  ok(!APP.includes('anime4k-webgpu') && !/HGSuperRes\.Session\b/.test(APP), 'app.js 不应直接接触超分库或 Session，只通过 HGSuperResUI 接线');
});

// =====================================================================
// P28-04 enhance.js 顶层零副作用与导出契约
// =====================================================================
await test('P28-04 enhance.js 顶层求值无 DOM/存储/网络/计时器副作用，导出契约稳定且无昂贵工作', () => {
  const traps = ['document', 'navigator', 'localStorage', 'MutationObserver', 'setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame', 'createImageBitmap', 'fetch', 'XMLHttpRequest'];
  const touched = [];
  const sandbox = { console, Promise, JSON, Math, Number, String, Object, Array, Error, Date };
  for (const key of traps) Object.defineProperty(sandbox, key, { configurable: true, get() { touched.push(key); throw new Error('top-level touched ' + key); } });
  vm.createContext(sandbox); sandbox.window = sandbox;
  let threw = null;
  try { vm.runInContext(ENHANCE, sandbox, { filename: 'enhance.js' }); } catch (e) { threw = e; }
  eq(threw, null, 'enhance.js 顶层求值不应访问 DOM/存储/计时器/网络: ' + (threw && threw.message));
  eq(touched, [], 'enhance.js 顶层不得触碰浏览器全局');
  const HG = sandbox.HGSuperRes;
  ok(HG && typeof HG === 'object', 'enhance.js 应暴露 window.HGSuperRes');
  eq(typeof HG.Session, 'function', 'HGSuperRes.Session 应为构造函数');
  eq(typeof HG.initUI, 'function', 'HGSuperRes.initUI 应为函数');
  eq(plain(HG.MODES), MODES, 'HGSuperRes.MODES 应为六预设');
  eq(plain(HG.SCALES), SCALES, 'HGSuperRes.SCALES 应为 1.5/2/3/4');
  eq(HG.LIB_URL, LIB_URL, 'HGSuperRes.LIB_URL 应指向 vendor 库');
  for (const m of MODES) ok(typeof HG.MODE_LABELS[m] === 'string' && HG.MODE_LABELS[m].length > 0, 'MODE_LABELS 应包含 ' + m);
  for (const bad of ['fetch(', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'import(', 'eval(', 'new Function', 'setInterval(', 'sendBeacon', 'importScripts', 'new Worker']) ok(!ENHANCE.includes(bad), 'enhance.js 不应包含 ' + bad);
  eq((ENHANCE.match(/createElement\('script'\)/g) || []).length, 1, 'enhance.js 只应在 loadLibrary 中创建一个 script 元素');
  ok(ENHANCE.indexOf("createElement('script')") > ENHANCE.indexOf('function loadLibrary'), 'script 创建应位于 loadLibrary 内');
  ok(ENHANCE.length * 20 < fs.statSync(VENDOR_INDEX).size, 'enhance.js 不应内联大库（体积远小于 vendor 库）');
  ok(ENHANCE.length < 100 * 1024, 'enhance.js 应保持轻量适配器体积');
});

// =====================================================================
// P28-05 initUI 能力检测 / 默认关闭 / 持久化白名单
// =====================================================================
await test('P28-05 initUI 能力检测/默认关闭/持久化只接受合法值', async () => {
  {
    const env = makeEnhanceSandbox({ dom: { doc: { getElementById: () => null } } });
    eq(env.HG.initUI({}), null, '缺少必要 DOM 时 initUI 应返回 null');
    eq(env.store.size, 0, '缺 DOM 时不应写存储');
  }
  {
    const rt = setupUi({ noGpu: true });
    ok(rt.api && typeof rt.api.getState === 'function', 'initUI 应返回 API');
    const st0 = rt.api.getState();
    eq(st0.supported, false, '无 navigator.gpu 应判定不支持');
    eq(st0.enabled, false, '不支持时默认关闭');
    eq(st0.status, 'off');
    ok(rt.dom.wrap.classList.contains('hidden'), '不支持时超分入口隐藏');
    ok(rt.dom.menu.classList.contains('hidden'), '菜单初始隐藏');
    eq(rt.dom.btn.getAttribute('aria-pressed'), 'false');
    eq(rt.dom.doc.head.children.length, 0, '初始化不应加载库');
    rt.dom.toggle.dispatch('click');
    eq(rt.api.getState().enabled, false, '不支持时点击开关不应开启');
    eq(rt.notify.length, 1, '不支持时点击开关应提示一次');
    ok(/WebGPU/.test(rt.notify[0]), '不支持提示应说明 WebGPU');
    eq(rt.store.has('hg_sr_enabled'), false, '不支持时点击开关不应持久化开启');
    eq(rt.gpuEnv.calls.adapters.length, 0);
  }
  {
    const gpuEnv = makeGpuEnv();
    const rt = setupUi({ gpuEnv, secure: false });
    ok(rt.dom.wrap.classList.contains('hidden'), '非安全上下文应隐藏超分入口');
    eq(rt.api.getState().supported, false, 'isSecureContext=false 即使有 navigator.gpu 也应判定不支持');
    eq(rt.api.getState().enabled, false);
    rt.dom.toggle.dispatch('click');
    eq(rt.api.getState().enabled, false);
    ok(rt.notify.length === 1 && /WebGPU/.test(rt.notify[0]), '非安全上下文提示应说明 WebGPU/HTTPS');
    eq(rt.store.has('hg_sr_enabled'), false);
    eq(rt.dom.doc.head.children.length, 0);
  }
  {
    const rt = setupUi({ playerOpen: true, video: { w: 640, h: 360 } });
    const st = rt.api.getState();
    eq(st.supported, true, 'navigator.gpu + 安全上下文应判定支持');
    eq(st.enabled, false, '默认关闭');
    eq(st.status, 'off');
    eq(st.mode, 'ModeA', '默认模式 ModeA');
    eq(st.scale, 2, '默认倍数 2×');
    eq(st.active, false);
    ok(!rt.dom.wrap.classList.contains('hidden'), '支持时显示超分入口');
    ok(rt.dom.canvas.classList.contains('hidden') && !rt.dom.video.classList.contains('sr-source'), '默认不显示超分画布');
    eq(rt.dom.btn.getAttribute('aria-pressed'), 'false');
    eq(rt.dom.btn.getAttribute('aria-busy'), 'false');
    eq(rt.dom.toggle.textContent, '已关闭');
    eq(rt.dom.label.textContent, '超分');
    ok(rt.dom.modes[0].classList.contains('on') && rt.dom.modes[0].getAttribute('aria-checked') === 'true', '默认高亮 ModeA');
    for (let i = 1; i < rt.dom.modes.length; i += 1) ok(!rt.dom.modes[i].classList.contains('on') && rt.dom.modes[i].getAttribute('aria-checked') === 'false', '非默认模式不应高亮: ' + MODES[i]);
    ok(rt.dom.scales[1].classList.contains('on') && rt.dom.scales[1].getAttribute('aria-checked') === 'true', '默认高亮 2×');
    for (const i of [0, 2, 3]) ok(!rt.dom.scales[i].classList.contains('on') && rt.dom.scales[i].getAttribute('aria-checked') === 'false', '非默认倍数不应高亮: ' + SCALES[i]);
    ok(rt.dom.hint.textContent.includes('不插帧') && rt.dom.hint.textContent.includes('帧率'), '关闭态提示应说明不插帧/不改变帧率');
    await flush();
    eq(rt.dom.doc.head.children.length, 0, '默认关闭时即使播放器打开也不应请求库');
    eq(rt.gpuEnv.calls.adapters.length, 0);
  }
  {
    const store = new Map([['hg_sr_mode', 'ModeCA'], ['hg_sr_scale', '3'], ['hg_sr_enabled', '1']]);
    const rt = setupUi({ playerOpen: false, store });
    const st = rt.api.getState();
    eq(st.enabled, true, 'hg_sr_enabled=1 应恢复开启');
    eq(st.status, 'starting', '播放器未开时恢复开启应为等待态');
    eq(st.mode, 'ModeCA', 'hg_sr_mode 合法值应恢复');
    eq(st.scale, 3, 'hg_sr_scale 合法值应恢复');
    eq(rt.dom.toggle.textContent, '已开启');
    eq(rt.dom.toggle.getAttribute('aria-pressed'), 'true');
    ok(rt.dom.modes[5].classList.contains('on') && rt.dom.modes[5].getAttribute('aria-checked') === 'true', '恢复 ModeCA 高亮');
    ok(rt.dom.scales[2].classList.contains('on') && rt.dom.scales[2].getAttribute('aria-checked') === 'true', '恢复 3× 高亮');
    eq(rt.dom.btn.getAttribute('aria-pressed'), 'true');
    eq(rt.dom.btn.getAttribute('aria-busy'), 'true');
    ok(/初始化|等待/.test(rt.dom.hint.textContent), '等待/初始化态提示');
    ok(rt.dom.canvas.classList.contains('hidden'), '未启动时画布保持隐藏');
    eq(rt.dom.doc.head.children.length, 0, '播放器关闭时恢复开启不应加载库');
    eq(rt.gpuEnv.calls.adapters.length, 0);
  }
  {
    const cases = [
      [{ hg_sr_enabled: 'yes', hg_sr_mode: 'ModeX', hg_sr_scale: '9' }, false, 'ModeA', 2],
      [{ hg_sr_enabled: 'true', hg_sr_mode: 'constructor', hg_sr_scale: 'abc' }, false, 'ModeA', 2],
      [{ hg_sr_enabled: '1', hg_sr_mode: '__proto__', hg_sr_scale: '2.5' }, true, 'ModeA', 2],
      [{ hg_sr_mode: 'ModeBB', hg_sr_scale: '1.5' }, false, 'ModeBB', 1.5],
      [{ hg_sr_mode: 'ModeAA', hg_sr_scale: '4' }, false, 'ModeAA', 4],
      [{ hg_sr_enabled: '1', hg_sr_mode: 'ModeA', hg_sr_scale: '' }, true, 'ModeA', 2],
    ];
    for (const item of cases) {
      const rt = setupUi({ store: new Map(Object.entries(item[0])) });
      const st = rt.api.getState();
      eq(st.enabled, item[1], 'hg_sr_enabled 只接受 "1": ' + JSON.stringify(item[0]));
      eq(st.mode, item[2], '非法/合法 mode 解析: ' + JSON.stringify(item[0]));
      eq(st.scale, item[3], '非法/合法 scale 解析: ' + JSON.stringify(item[0]));
    }
  }
  {
    const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
    const rt = setupUi({ localStorage: broken });
    eq(rt.api.getState().enabled, false, '存储读取抛错应回退默认关闭');
    eq(rt.api.getState().mode, 'ModeA');
    eq(rt.api.getState().scale, 2);
    rt.dom.toggle.dispatch('click');
    eq(rt.api.getState().enabled, true, '存储写入失败不应阻止本次会话开启');
    eq(rt.api.getState().status, 'starting');
  }
  {
    const rt = setupUi({ localStorageGetterThrows: true });
    eq(rt.api.getState().supported, true, 'localStorage getter 抛错不应影响 UI 初始化');
    eq(rt.api.getState().enabled, false);
    rt.dom.toggle.dispatch('click');
    eq(rt.api.getState().enabled, true, 'localStorage getter 抛错时仍可临时开启');
  }
  {
    const rt = setupUi({ playerOpen: false });
    rt.dom.toggle.dispatch('click');
    eq(rt.store.get('hg_sr_enabled'), '1', '开启写入 hg_sr_enabled=1');
    eq(rt.api.getState().enabled, true);
    eq(rt.api.getState().status, 'starting');
    eq(rt.dom.btn.getAttribute('aria-pressed'), 'true');
    eq(rt.dom.btn.getAttribute('aria-busy'), 'true');
    ok(rt.dom.label.textContent.includes('超分'), '开启但未就绪时标签仍为超分');
    eq(rt.dom.doc.head.children.length, 0, '播放器未就绪不应加载库');
    rt.dom.modes[2].dispatch('click');
    eq(rt.store.get('hg_sr_mode'), 'ModeC', '点击模式写入 hg_sr_mode');
    eq(rt.api.getState().mode, 'ModeC');
    ok(rt.dom.modes[2].classList.contains('on') && rt.dom.modes[2].getAttribute('aria-checked') === 'true', 'ModeC 高亮');
    rt.dom.scales[3].dispatch('click');
    eq(rt.store.get('hg_sr_scale'), '4', '点击倍数写入 hg_sr_scale');
    eq(rt.api.getState().scale, 4);
    ok(rt.dom.scales[3].classList.contains('on'), '4× 高亮');
    rt.dom.modes[2].setAttribute('data-sr-mode', 'ModeZ');
    rt.dom.scales[3].setAttribute('data-sr-scale', '99');
    rt.dom.modes[2].dispatch('click'); rt.dom.scales[3].dispatch('click');
    eq(rt.api.getState().mode, 'ModeC', '非法 mode 点击应被忽略');
    eq(rt.api.getState().scale, 4, '非法 scale 点击应被忽略');
    eq(rt.store.get('hg_sr_mode'), 'ModeC');
    eq(rt.store.get('hg_sr_scale'), '4');
    eq([...rt.store.keys()].sort(), ['hg_sr_enabled', 'hg_sr_mode', 'hg_sr_scale'], '只使用三个约定设置键');
    rt.dom.toggle.dispatch('click');
    eq(rt.store.get('hg_sr_enabled'), '0', '关闭写入 hg_sr_enabled=0');
    eq(rt.api.getState().enabled, false);
    eq(rt.api.getState().status, 'off');
    eq(rt.dom.toggle.textContent, '已关闭');
    eq(rt.dom.btn.getAttribute('aria-pressed'), 'false');
    ok(rt.notify.includes('超分已关闭'), '关闭应提示超分已关闭');
  }
});

// =====================================================================
// P28-06 菜单开合 / sticky hook
// =====================================================================
await test('P28-06 initUI 超分菜单：开合/内部点击/外部点击/Escape/closeMenu 通知宿主 onMenuChange', () => {
  const rt = setupUi({ playerOpen: false });
  const btn = rt.dom.btn; const menu = rt.dom.menu;
  ok(menu.classList.contains('hidden'), '菜单初始隐藏');
  eq(btn.getAttribute('aria-expanded'), 'false');
  eq(rt.menuCalls.length, 0, '初始不应通知宿主');
  let ev = btn.dispatch('click');
  ok(ev.propagationStopped === true, '按钮点击应阻止冒泡');
  ok(!menu.classList.contains('hidden'), '点击按钮应打开菜单');
  eq(btn.getAttribute('aria-expanded'), 'true');
  eq(rt.menuCalls, [true], '打开菜单应通知宿主 true（保持控制层）');
  btn.dispatch('click');
  ok(menu.classList.contains('hidden'), '再次点击按钮应关闭菜单');
  eq(btn.getAttribute('aria-expanded'), 'false');
  eq(rt.menuCalls, [true, false], '关闭菜单应通知宿主 false');
  btn.dispatch('click');
  rt.dom.doc.dispatch('click', { target: rt.dom.toggle });
  ok(!menu.classList.contains('hidden'), '点击菜单内部不应关闭');
  eq(rt.menuCalls, [true, false, true], '内部点击不应通知宿主');
  rt.dom.doc.dispatch('click', { target: rt.dom.body });
  ok(menu.classList.contains('hidden'), '点击菜单外部应关闭');
  eq(rt.menuCalls, [true, false, true, false]);
  btn.dispatch('click');
  const keyEv = rt.dom.doc.dispatch('keydown', { key: 'Escape' });
  ok(menu.classList.contains('hidden'), 'Escape 应关闭菜单');
  ok(keyEv.defaultPrevented && keyEv.propagationStopped, 'Escape 关闭时应阻止默认与冒泡');
  eq(rt.menuCalls, [true, false, true, false, true, false]);
  const keyEv2 = rt.dom.doc.dispatch('keydown', { key: 'Escape' });
  eq(keyEv2.defaultPrevented, false, '菜单已关闭时 Escape 不应处理');
  eq(rt.menuCalls.length, 6);
  rt.api.closeMenu();
  eq(rt.menuCalls.length, 6, '菜单已关闭时 closeMenu 不应重复通知');
  btn.dispatch('click');
  rt.api.closeMenu();
  eq(rt.menuCalls.length, 8, 'closeMenu 打开状态下关闭应通知 false');
  rt.api.closeMenu();
  eq(rt.menuCalls.length, 8, 'closeMenu 幂等');
  btn.dispatch('click');
  const enterEv = rt.dom.doc.dispatch('keydown', { key: 'Enter' });
  ok(!menu.classList.contains('hidden'), '非 Escape 按键不应关闭菜单');
  eq(enterEv.defaultPrevented, false);
  rt.dom.doc.dispatch('click', { target: rt.dom.btn });
  ok(!menu.classList.contains('hidden'), '点击包装内部（按钮）不应被文档捕获误关');
  // 真实方向键：菜单在捕获阶段阻止冒泡，因此必须同时在该阶段完成 roving 导航；
  // 否则事件到不了菜单，也不会切换模式/倍数（曾由无头 Chrome S3A 抓到）。
  eq(rt.dom.doc.activeElement, rt.dom.modes[0], '打开菜单后焦点应在当前模式');
  const beforeStored = JSON.stringify([...rt.store]);
  const arrowEv = rt.dom.doc.dispatch('keydown', { key: 'ArrowRight', target: rt.dom.modes[0] });
  ok(arrowEv.defaultPrevented && arrowEv.propagationStopped, '方向键应由菜单消费，不触发播放器快捷键');
  eq(rt.api.getState().mode, 'ModeB', 'ArrowRight 从 ModeA 切到 ModeB');
  eq(rt.dom.doc.activeElement, rt.dom.modes[1], '焦点随选中模式移动');
  eq(rt.dom.modes[1].getAttribute('aria-checked'), 'true');
  eq(rt.dom.modes[1].tabIndex, 0);
  eq(rt.dom.modes[0].getAttribute('aria-checked'), 'false');
  eq(rt.dom.modes[0].tabIndex, -1);
  eq(rt.dom.doc.dispatch('keydown', { key: 'End', target: rt.dom.modes[1] }).defaultPrevented, true);
  eq(rt.api.getState().mode, 'ModeCA', 'End 到最后一个模式');
  eq(rt.dom.doc.dispatch('keydown', { key: 'ArrowLeft', target: rt.dom.modes[5] }).defaultPrevented, true);
  eq(rt.api.getState().mode, 'ModeBB', 'ArrowLeft 向上一个模式移动并循环');
  eq(rt.dom.doc.dispatch('keydown', { key: 'Home', target: rt.dom.modes[4] }).defaultPrevented, true);
  eq(rt.api.getState().mode, 'ModeA', 'Home 回到首个模式');
  eq(rt.dom.doc.dispatch('keydown', { key: 'ArrowDown', target: rt.dom.scales[1] }).defaultPrevented, true);
  eq(rt.api.getState().scale, 3, '倍数 radiogroup 的 ArrowDown 可切换');
  eq(rt.dom.doc.activeElement, rt.dom.scales[2]);
  eq(rt.dom.doc.dispatch('keydown', { key: 'Home', target: rt.dom.scales[2] }).defaultPrevented, true);
  eq(rt.api.getState().scale, 1.5, '倍数 Home 选 1.5×');
  ok(JSON.stringify([...rt.store]) !== beforeStored, '键盘切换持久化显式偏好');
  const keyMEv = rt.dom.doc.dispatch('keydown', { key: 'm', target: rt.dom.modes[0] });
  ok(!keyMEv.defaultPrevented && keyMEv.propagationStopped, '菜单内字母键不触发播放器，且由控件保留默认行为');
  const videoEv = rt.dom.doc.dispatch('keydown', { key: 'ArrowRight', target: rt.dom.video });
  ok(!videoEv.propagationStopped && !videoEv.defaultPrevented, '焦点不在菜单时不截获播放器快捷键');
  // 点说明文字/空白处不改焦点；按钮仍可正常点击；Tab 真正离开控件时菜单关闭，不留下看不见的按键拦截。
  const textDown = rt.dom.menu.dispatch('mousedown', { target: rt.dom.hint });
  ok(textDown.defaultPrevented, '按下非按钮文字时阻止默认转移焦点，保留当前选项焦点');
  const buttonDown = rt.dom.menu.dispatch('mousedown', { target: rt.dom.toggle });
  ok(!buttonDown.defaultPrevented, '按下菜单按钮不应被拦截');
  rt.dom.wrap.dispatch('focusout', { relatedTarget: rt.dom.scales[0] });
  ok(!menu.classList.contains('hidden'), '焦点仍在控件内的按钮间移动不关闭菜单');
  eq(rt.dom.doc.activeElement, rt.dom.scales[0]);
  rt.dom.wrap.dispatch('focusout', { relatedTarget: rt.dom.video });
  ok(menu.classList.contains('hidden'), '焦点经 Tab 等方式移出控件时关闭菜单，避免后台拦截播放器按键');
  eq(btn.getAttribute('aria-expanded'), 'false');
  eq(rt.menuCalls[rt.menuCalls.length - 1], false, '失焦关闭仍通知宿主恢复控制层自动隐藏');
});

// =====================================================================
// P28-07 按需加载库（成功路径）
// =====================================================================
await test('P28-07 按需加载：默认不请求库，开启且播放器/视频就绪后才插入 data-hg-sr-lib 脚本并激活，库只加载一次', async () => {
  const libPack = makeFakeLib();
  const rt = setupUi({ playerOpen: true, video: { w: 640, h: 360 }, noLib: true, libPack });
  const head = rt.dom.doc.head;
  await flush();
  eq(head.children.length, 0, '默认关闭时不应请求库');
  eq(rt.gpuEnv.calls.adapters.length, 0);
  rt.dom.toggle.dispatch('click');
  eq(rt.api.getState().status, 'starting', '开启后先进入初始化中');
  eq(rt.store.get('hg_sr_enabled'), '1');
  await flush();
  eq(head.children.length, 1, '开启后应按需插入一个库脚本');
  const script = head.children[0];
  eq(script.tagName, 'SCRIPT');
  eq(script.src, LIB_URL, '脚本 src 应指向 vendor 库');
  eq(script.async, true, '脚本应 async 加载');
  eq(script.getAttribute('data-hg-sr-lib'), '1', '脚本应带 data-hg-sr-lib 标记');
  eq(rt.gpuEnv.calls.adapters.length, 0, '库加载完成前不应请求适配器');
  eq(rt.api.getState().status, 'starting');
  rt.sandbox['anime4k-webgpu'] = libPack.lib;
  script.onload();
  await flush(8);
  const st = rt.api.getState();
  eq(st.status, 'active', '库加载后应激活');
  eq(st.active, true);
  eq(st.enabled, true);
  eq(rt.gpuEnv.calls.adapters.length, 1, '应只请求一次适配器');
  eq(plain(rt.gpuEnv.calls.adapters[0]), { powerPreference: 'high-performance' });
  eq(head.children.length, 1, '库只应加载一次');
  eq(rt.dom.canvas.width, 1280, '画布宽度应为 640×2');
  eq(rt.dom.canvas.height, 720, '画布高度应为 360×2');
  ok(!rt.dom.canvas.classList.contains('hidden'), '激活后显示超分画布');
  ok(rt.dom.video.classList.contains('sr-source'), '激活后原 video 应让出画面');
  ok(rt.dom.stage.classList.contains('sr-active'), '激活后 pStage 应标记 sr-active');
  ok(rt.dom.btn.classList.contains('on'), '激活后按钮高亮');
  eq(rt.dom.btn.getAttribute('aria-busy'), 'false');
  eq(rt.dom.btn.getAttribute('aria-pressed'), 'true');
  ok(rt.dom.label.textContent.includes('2'), '激活后标签显示当前倍数');
  ok(rt.dom.hint.textContent.includes('640×360') && rt.dom.hint.textContent.includes('1280×720') && rt.dom.hint.textContent.includes('ModeA'), '运行提示应包含源/目标尺寸与模式');
  eq(st.deviceWidth, 640); eq(st.deviceHeight, 360);
  eq(rt.libPack.calls.modes.length, 1, '应按模式实例化一次');
  eq(rt.libPack.calls.modes[0].mode, 'ModeA', '默认使用 ModeA');
  eq(plain(rt.libPack.calls.modes[0].config.nativeDimensions), { width: 640, height: 360 });
  eq(plain(rt.libPack.calls.modes[0].config.targetDimensions), { width: 1280, height: 720 });
  rt.dom.toggle.dispatch('click');
  await flush(6);
  eq(rt.api.getState().enabled, false, '点击关闭开关应禁用');
  eq(rt.api.getState().status, 'off');
  eq(rt.store.get('hg_sr_enabled'), '0');
  eq(rt.gpuEnv.calls.destroy, 1, '关闭应销毁设备');
  eq(rt.gpuEnv.calls.unconfigure, 1, '关闭应 unconfigure 画布');
  ok(rt.dom.canvas.classList.contains('hidden'), '关闭后隐藏画布');
  ok(!rt.dom.video.classList.contains('sr-source'), '关闭后恢复原 video 画面');
  eq(rt.dom.canvas.width, 1, '关闭后画布复位 1×1');
  eq(rt.dom.canvas.height, 1);
  ok(rt.notify.includes('超分已关闭'));
  rt.dom.toggle.dispatch('click');
  await flush(8);
  eq(rt.api.getState().status, 'active', '重新开启应直接激活');
  eq(head.children.length, 1, '库已缓存，重新开启不应再插入脚本');
  eq(rt.gpuEnv.calls.adapters.length, 2);
});

// =====================================================================
// P28-08 按需加载失败与重试
// =====================================================================
await test('P28-08 按需加载失败：脚本 onerror 停止超分并提示、脚本被移除、再次开启重新加载可成功', async () => {
  const libPack = makeFakeLib();
  const rt = setupUi({ playerOpen: true, video: { w: 640, h: 360 }, noLib: true, libPack });
  const head = rt.dom.doc.head;
  rt.dom.toggle.dispatch('click');
  await flush();
  eq(head.children.length, 1);
  const first = head.children[0];
  first.onerror();
  await flush(8);
  const st = rt.api.getState();
  eq(st.enabled, false, '加载失败应关闭超分');
  eq(st.status, 'off');
  eq(st.active, false);
  eq(rt.store.get('hg_sr_enabled'), '1', '加载失败是瞬态错误，应保留显式开启偏好供下次重试');
  eq(rt.notify.length, 1, '加载失败应提示一次');
  ok(/超分已停止/.test(rt.notify[0]) && /加载失败/.test(rt.notify[0]), '提示应说明超分停止且组件加载失败');
  eq(first.parentNode, null, 'onerror 后应移除脚本节点');
  eq(head.children.length, 0);
  eq(rt.gpuEnv.calls.adapters.length, 0);
  ok(rt.dom.canvas.classList.contains('hidden'));
  eq(rt.dom.btn.getAttribute('aria-pressed'), 'false');
  eq(rt.dom.btn.getAttribute('aria-busy'), 'false');
  rt.dom.toggle.dispatch('click');
  await flush();
  eq(head.children.length, 1, '重试应重新插入脚本');
  const second = head.children[0];
  ok(second !== first, '重试应创建新脚本节点');
  eq(second.src, LIB_URL);
  rt.sandbox['anime4k-webgpu'] = libPack.lib;
  second.onload();
  await flush(8);
  eq(rt.api.getState().status, 'active', '重试加载成功应激活');
  eq(rt.gpuEnv.calls.adapters.length, 1);
});

// =====================================================================
// P28-09 UI 错误路径
// =====================================================================
await test('P28-09 UI 错误路径：无适配器/目标超限/设备丢失/未捕获渲染错误都会关闭并清理 GPU 资源', async () => {
  {
    const gpuEnv = makeGpuEnv({ adapterNull: true });
    const rt = setupUi({ gpuEnv, playerOpen: true, video: { w: 640, h: 360 } });
    rt.dom.toggle.dispatch('click');
    await flush(10);
    const st = rt.api.getState();
    eq(st.enabled, false, '无适配器应关闭超分');
    eq(st.status, 'off');
    eq(st.active, false);
    eq(rt.store.get('hg_sr_enabled'), '1', '运行期失败不应覆盖用户开启偏好');
    eq(rt.gpuEnv.calls.adapters.length, 2, 'requestAdapter 失败后应再尝试一次默认适配器');
    ok(rt.notify.some((m) => /超分已停止/.test(m) && /适配器/.test(m)), '无适配器应提示');
    ok(rt.dom.canvas.classList.contains('hidden') && !rt.dom.video.classList.contains('sr-source'));
    eq(rt.dom.btn.getAttribute('aria-pressed'), 'false');
    eq(rt.dom.btn.getAttribute('aria-busy'), 'false');
    eq(rt.gpuEnv.calls.configure.length, 0);
  }
  {
    const gpuEnv = makeGpuEnv({ limit: 512 });
    const rt = setupUi({ gpuEnv, playerOpen: true, video: { w: 640, h: 360 } });
    rt.dom.toggle.dispatch('click');
    await flush(10);
    const st = rt.api.getState();
    eq(st.enabled, false, '目标分辨率超限应关闭超分');
    eq(st.status, 'off');
    eq(rt.store.get('hg_sr_enabled'), '1', '超限停止不应覆盖用户开启偏好');
    ok(rt.notify.some((m) => /超分已停止/.test(m) && /1280×720/.test(m) && /512/.test(m)), '超限提示应包含目标尺寸与上限');
    eq(rt.gpuEnv.calls.destroy, 1, '启动失败后应销毁已创建的设备');
    eq(rt.gpuEnv.calls.configure.length, 0);
  }
  {
    const gpuEnv = makeGpuEnv();
    const rt = setupUi({ gpuEnv, playerOpen: true, video: { w: 640, h: 360 } });
    rt.dom.toggle.dispatch('click');
    await flush(10);
    eq(rt.api.getState().status, 'active');
    eq(rt.store.get('hg_sr_enabled'), '1');
    gpuEnv.lose({ reason: 'destroyed' });
    await flush(10);
    const st = rt.api.getState();
    eq(st.enabled, false, '设备丢失应关闭超分');
    eq(st.status, 'off');
    eq(st.active, false);
    eq(rt.store.get('hg_sr_enabled'), '1', '设备丢失后保留偏好，再次开启或下次加载可以重试');
    ok(rt.notify.some((m) => /超分已停止/.test(m) && /图形设备丢失/.test(m)), '设备丢失提示');
    eq(rt.gpuEnv.calls.destroy, 1);
    eq(rt.gpuEnv.calls.unconfigure, 1);
    ok(rt.dom.canvas.classList.contains('hidden') && !rt.dom.video.classList.contains('sr-source'));
  }
  {
    const gpuEnv = makeGpuEnv();
    const rt = setupUi({ gpuEnv, playerOpen: true, video: { w: 640, h: 360 } });
    rt.dom.toggle.dispatch('click');
    await flush(10);
    eq(rt.api.getState().status, 'active');
    gpuEnv.emitUncaptured({ message: 'gpu boom' });
    await flush(6);
    const st = rt.api.getState();
    eq(st.enabled, false, '未捕获渲染错误应关闭超分');
    eq(st.status, 'off');
    eq(rt.store.get('hg_sr_enabled'), '1', '渲染错误停止本次会话，但不改写显式开启偏好');
    ok(rt.notify.some((m) => /超分已停止/.test(m) && /gpu boom/.test(m)), '渲染错误信息应透传给用户');
    eq(gpuEnv.calls.destroy, 1);
    eq(gpuEnv.calls.unconfigure, 1);
  }
});

// =====================================================================
// P28-10 UI 播放器生命周期
// =====================================================================
await test('P28-10 UI 播放器生命周期：onPlayerClose 释放 GPU/隐藏画布/复位尺寸，重开播放器或换源后重建会话', async () => {
  const gpuEnv = makeGpuEnv();
  const libPack = makeFakeLib();
  const rt = setupUi({ gpuEnv, libPack, playerOpen: true, video: { w: 640, h: 360 } });
  eq(rt.observers.length, 1, '应创建 MutationObserver 监听播放器显隐');
  eq(plain(rt.observers[0].options.attributeFilter), ['class'], '只监听 class 属性');
  rt.dom.toggle.dispatch('click');
  await flush(10);
  eq(rt.api.getState().status, 'active');
  eq(gpuEnv.calls.devices.length, 1);
  rt.api.onPlayerClose();
  eq(rt.api.getState().status, 'starting', '播放器关闭后开启偏好保留，状态回到等待');
  eq(rt.api.getState().enabled, true);
  eq(rt.api.getState().active, false);
  eq(gpuEnv.calls.destroy, 1, 'onPlayerClose 应销毁设备');
  eq(gpuEnv.calls.unconfigure, 1, 'onPlayerClose 应 unconfigure 画布');
  ok(rt.dom.canvas.classList.contains('hidden'));
  ok(!rt.dom.video.classList.contains('sr-source'));
  eq(rt.dom.canvas.width, 1, 'onPlayerClose 后画布复位 1×1');
  eq(rt.dom.canvas.height, 1);
  eq(rt.store.get('hg_sr_enabled'), '1', '关闭播放器不应改变用户开启偏好');
  eq(rt.dom.btn.getAttribute('aria-pressed'), 'true');
  eq(rt.dom.btn.getAttribute('aria-busy'), 'true');
  rt.dom.player.classList.remove('hidden');
  rt.observers[0].trigger();
  await flush(10);
  eq(rt.api.getState().status, 'active', '重新打开播放器应自动重启');
  eq(gpuEnv.calls.devices.length, 2);
  eq(rt.dom.canvas.width, 1280);
  eq(rt.dom.canvas.height, 720);
  ok(!rt.dom.canvas.classList.contains('hidden'));
  rt.api.onPlayerSource();
  await flush(10);
  eq(rt.api.getState().status, 'active', '换源后应重建并激活');
  eq(gpuEnv.calls.devices.length, 3);
  eq(gpuEnv.calls.destroy, 2, '换源应清理旧会话');
  eq(gpuEnv.calls.unconfigure, 2);
  rt.dom.player.classList.add('hidden');
  rt.observers[0].trigger();
  await flush(6);
  eq(gpuEnv.calls.destroy, 3, '播放器隐藏应停止会话');
  eq(gpuEnv.calls.unconfigure, 3);
  eq(rt.api.getState().active, false);
  ok(rt.dom.canvas.classList.contains('hidden'));
  eq(rt.api.getState().status, 'starting');
});

// =====================================================================
// P28-11 Session 正常生命周期
// =====================================================================
await test('P28-11 Session 正常生命周期：start 配置+首帧绘制，rVFC/seek 重绘，stop 幂等清理 unconfigure/destroy/cancel', async () => {
  const libPack = makeFakeLib();
  const gpuEnv = makeGpuEnv();
  const env = makeSessionEnv({ gpuEnv, libPack, video: { w: 640, h: 360, readyState: 4 } });
  const video = env.dom.video; const canvas = env.dom.canvas;
  const errors = []; const losts = [];
  const session = new env.HG.Session(video, canvas, { mode: 'ModeB', scale: 2, onError: (e) => errors.push(e), onLost: (i) => losts.push(i) });
  eq(session.stopped, false);
  eq(gpuEnv.calls.deviceRequests, 0);
  eq(video.listenerCount('seeked'), 0);
  await session.start();
  eq(plain(gpuEnv.calls.adapters[0]), { powerPreference: 'high-performance' }, '优先请求高性能适配器');
  eq(gpuEnv.calls.adapters.length, 1);
  eq(gpuEnv.calls.deviceRequests, 1);
  eq(gpuEnv.calls.configure.length, 1, '应 configure 一次 WebGPU 画布');
  eq(gpuEnv.calls.configure[0].device, gpuEnv.calls.devices[0]);
  eq(gpuEnv.calls.configure[0].format, 'bgra8unorm');
  eq(gpuEnv.calls.configure[0].alphaMode, 'opaque');
  eq(gpuEnv.calls.formatCalls, 1);
  eq(canvas.width, 1280, '画布宽度 = 源宽×倍数');
  eq(canvas.height, 720, '画布高度 = 源高×倍数');
  eq(gpuEnv.calls.textures.length, 1, '应创建输入纹理');
  eq(plain(gpuEnv.calls.textures[0].size), [640, 360, 1]);
  eq(gpuEnv.calls.textures[0].format, 'rgba16float');
  eq(gpuEnv.calls.textures[0].label, 'hg-sr-video-frame');
  eq(gpuEnv.calls.textures[0].usage, 4 | 2 | 16, '输入纹理 usage 应含 TEXTURE_BINDING/COPY_DST/RENDER_ATTACHMENT');
  eq(libPack.calls.modes.length, 1, '应按模式实例化一次');
  eq(libPack.calls.modes[0].mode, 'ModeB');
  eq(plain(libPack.calls.modes[0].config.nativeDimensions), { width: 640, height: 360 });
  eq(plain(libPack.calls.modes[0].config.targetDimensions), { width: 1280, height: 720 });
  eq(libPack.calls.modes[0].config.inputTexture, gpuEnv.calls.createdTextures[0], '模式应接收同一输入纹理');
  eq(gpuEnv.calls.renderPipelines.length, 1, '应创建呈现管线');
  eq(gpuEnv.calls.renderPipelines[0].fragment.targets[0].format, 'bgra8unorm');
  eq(gpuEnv.calls.draws.length, 1, '首帧应 draw 一次');
  eq(gpuEnv.calls.draws[0], 6, '满屏 quad 应 draw 6 个顶点');
  eq(gpuEnv.calls.submits.length, 1, '首帧应提交一次命令');
  eq(libPack.calls.passes, 1, '首帧应执行一次算法 pass');
  eq(libPack.calls.outputViews, 1, '应取用一次算法输出纹理视图');
  eq(gpuEnv.calls.copies.length, 1, '首帧应拷贝一次视频帧');
  eq(gpuEnv.calls.copies[0].source.source, video, '首帧应从 video 拷贝');
  eq(plain(gpuEnv.calls.copies[0].size), [640, 360]);
  eq(video.listenerCount('seeked'), 1, '应监听 seeked 以重绘');
  eq(video._frameCbs.size, 1, '应注册帧回调');
  eq(session.width, 640); eq(session.height, 360); eq(session.targetWidth, 1280); eq(session.targetHeight, 720);
  eq(session.stopped, false);
  video.fireFrame(1);
  await flush(4);
  eq(libPack.calls.passes, 2, '帧回调应触发重绘');
  eq(gpuEnv.calls.submits.length, 2);
  eq(video._frameCbs.size, 1, '帧回调应重新调度下一帧');
  video.dispatch('seeked');
  await flush(4);
  eq(libPack.calls.passes, 3, 'seeked 应立即重绘');
  eq(gpuEnv.calls.submits.length, 3);
  session.stop();
  eq(session.stopped, true);
  eq(gpuEnv.calls.unconfigure, 1, 'stop 应 unconfigure 画布');
  eq(gpuEnv.calls.destroy, 1, 'stop 应 destroy 设备');
  eq(video.listenerCount('seeked'), 0, 'stop 应移除 seeked 监听');
  eq(video._frameCbs.size, 0, 'stop 应取消未执行的帧回调');
  eq(video._cancelCount, 1, 'stop 应调用 cancelVideoFrameCallback');
  session.stop(); session.stop();
  eq(gpuEnv.calls.unconfigure, 1, 'stop 幂等：unconfigure 只调用一次');
  eq(gpuEnv.calls.destroy, 1, 'stop 幂等：destroy 只调用一次');
  eq(video._cancelCount, 1, 'stop 幂等：cancel 只调用一次');
  video.dispatch('seeked'); video.fireFrame(2);
  await flush(4);
  eq(libPack.calls.passes, 3, '停止后事件/回调不得再触发渲染');
  eq(gpuEnv.calls.submits.length, 3);
  eq(errors.length, 0, '正常生命周期不应回调错误');
  eq(losts.length, 0);
});

// =====================================================================
// P28-12 rAF fallback
// =====================================================================
await test('P28-12 rVFC 不可用时回退 requestAnimationFrame，stop 取消动画帧句柄', async () => {
  const gpuEnv = makeGpuEnv();
  const env = makeSessionEnv({ gpuEnv, video: { w: 320, h: 180, readyState: 4, rvfc: false } });
  const session = new env.HG.Session(env.dom.video, env.dom.canvas, { mode: 'ModeA', scale: 1.5 });
  await session.start();
  eq(env.rafCalls.length, 1, '应通过 requestAnimationFrame 调度');
  eq(session.raf, 1);
  eq(env.dom.canvas.width, 480);
  eq(env.dom.canvas.height, 270);
  env.rafCalls[0](16);
  await flush(4);
  eq(env.rafCalls.length, 2, '动画帧回调应重新调度');
  eq(env.libPack.calls.passes, 2, '动画帧回调应触发绘制');
  session.stop();
  eq(env.cancelRafCalls.length, 1, 'stop 应取消动画帧');
  eq(env.cancelRafCalls[0], 2, '应取消最新注册的动画帧句柄');
  eq(gpuEnv.calls.destroy, 1);
  eq(gpuEnv.calls.unconfigure, 1);
});

// =====================================================================
// P28-13 Session 启动错误
// =====================================================================
await test('P28-13 Session 启动错误：无 WebGPU/无适配器/非法参数/目标过大/无画布上下文/算法缺失/库加载失败', async () => {
  {
    const libPack = makeFakeLib();
    const env = makeSessionEnv({ libPack, navigator: {} });
    const s = new env.HG.Session(env.dom.video, env.dom.canvas, { mode: 'ModeA', scale: 2 });
    const e = await rejection(s.start());
    ok(e, 'navigator 无 gpu 应拒绝');
    eq(e.code, 'WEBGPU_UNAVAILABLE');
    eq(env.dom.doc.head.children.length, 0, '无 WebGPU 时不应加载库');
    eq(env.gpuEnv.calls.adapters.length, 0);
  }
  {
    const env = makeSessionEnv({ noGpu: true });
    const s = new env.HG.Session(env.dom.video, env.dom.canvas, { mode: 'ModeA', scale: 2 });
    const e = await rejection(s.start());
    ok(e, '无 navigator 应拒绝');
    eq(e.code, 'WEBGPU_UNAVAILABLE');
  }
  {
    const env = makeSessionEnv({ gpuOpts: { adapterNull: true } });
    const s = new env.HG.Session(env.dom.video, env.dom.canvas, { mode: 'ModeA', scale: 2 });
    const e = await rejection(s.start());
    ok(e, '两次适配器请求均 null 应拒绝');
    eq(e.code, 'WEBGPU_NO_ADAPTER');
    eq(env.gpuEnv.calls.adapters.length, 2);
    eq(plain(env.gpuEnv.calls.adapters[0]), { powerPreference: 'high-performance' });
    eq(env.gpuEnv.calls.adapters[1], null, '第二次适配器请求应不带 powerPreference');
    eq(env.gpuEnv.calls.deviceRequests, 0);
  }
  {
    const env = makeSessionEnv({ gpuOpts: { adapterNullOnce: true } });
    const s = new env.HG.Session(env.dom.video, env.dom.canvas, { mode: 'ModeA', scale: 2 });
    await s.start();
    eq(env.gpuEnv.calls.adapters.length, 2, '首次 null 应回退第二次请求');
    eq(plain(env.gpuEnv.calls.adapters[0]), { powerPreference: 'high-performance' });
    eq(env.gpuEnv.calls.adapters[1], null);
    eq(env.gpuEnv.calls.configure.length, 1);
    s.stop();
  }
  {
    const badOptions = [{ mode: 'ModeZ', scale: 2 }, { mode: 'ModeA', scale: 2.5 }, { mode: 'ModeA', scale: 0 }, { mode: '', scale: 4 }, { mode: 'ModeA', scale: '2' }];
    for (const opt of badOptions) {
      const env = makeSessionEnv();
      const s = new env.HG.Session(env.dom.video, env.dom.canvas, opt);
      const e = await rejection(s.start());
      ok(e, '非法参数应拒绝: ' + JSON.stringify(opt));
      eq(e.code, 'BAD_OPTIONS', '非法参数错误码: ' + JSON.stringify(opt));
      eq(env.gpuEnv.calls.adapters.length, 0, '非法参数不应请求适配器');
    }
  }
  {
    const env = makeSessionEnv({ gpuOpts: { limit: 1024 }, video: { w: 640, h: 360 } });
    const s = new env.HG.Session(env.dom.video, env.dom.canvas, { mode: 'ModeA', scale: 4 });
    const e = await rejection(s.start());
    ok(e, '目标超限应拒绝');
    eq(e.code, 'WEBGPU_TARGET_TOO_LARGE');
    ok(e.message.includes('2560') && e.message.includes('1440') && e.message.includes('1024'), '超限错误应包含目标尺寸与显卡上限');
    eq(env.gpuEnv.calls.deviceRequests, 1);
    eq(env.gpuEnv.calls.configure.length, 0);
    s.stop();
    eq(env.gpuEnv.calls.destroy, 1, '调用方 stop 应销毁已创建的设备');
  }
  {
    const env = makeSessionEnv({ noCtx: true });
    const s = new env.HG.Session(env.dom.video, env.dom.canvas, { mode: 'ModeA', scale: 2 });
    const e = await rejection(s.start());
    ok(e, '画布无 webgpu 上下文应拒绝');
    eq(e.code, 'WEBGPU_UNAVAILABLE');
    eq(env.gpuEnv.calls.configure.length, 0);
    s.stop();
    eq(env.gpuEnv.calls.destroy, 1);
    eq(env.gpuEnv.calls.unconfigure, 0, '未 configure 成功不应 unconfigure');
  }
  {
    const env = makeSessionEnv({ libOpts: { omit: 'ModeC' } });
    const s = new env.HG.Session(env.dom.video, env.dom.canvas, { mode: 'ModeC', scale: 2 });
    const e = await rejection(s.start());
    ok(e, '库缺少对应算法应拒绝');
    eq(e.code, 'LIB_LOAD_FAILED');
    ok(e.message.includes('ModeC'), '错误信息应包含缺失的算法名');
    eq(env.gpuEnv.calls.textures.length, 0, '算法缺失不应创建输入纹理');
    s.stop();
    eq(env.gpuEnv.calls.destroy, 1);
  }
  {
    const env = makeSessionEnv({ libOpts: { badPreset: true } });
    const s = new env.HG.Session(env.dom.video, env.dom.canvas, { mode: 'ModeA', scale: 2 });
    const e = await rejection(s.start());
    ok(e, '管线对象缺少 pass/getOutputTexture 应拒绝');
    eq(e.code, 'LIB_LOAD_FAILED');
    s.stop();
  }
  {
    const env = makeSessionEnv({ noLib: true });
    const s = new env.HG.Session(env.dom.video, env.dom.canvas, { mode: 'ModeA', scale: 2 });
    const p = s.start();
    const script = env.dom.doc.head.children[0];
    ok(script && script.src === LIB_URL, '无全局库时应插入脚本');
    script.onerror();
    const e = await rejection(p);
    ok(e, '脚本加载失败应拒绝');
    eq(e.code, 'LIB_LOAD_FAILED');
    ok(e.message.includes('加载失败'));
    eq(script.parentNode, null, 'onerror 后应移除脚本');
    eq(env.dom.doc.head.children.length, 0);
    eq(env.gpuEnv.calls.adapters.length, 0);
    const s2 = new env.HG.Session(env.dom.video, env.dom.canvas, { mode: 'ModeA', scale: 2 });
    const p2 = s2.start();
    const script2 = env.dom.doc.head.children[0];
    ok(script2 && script2 !== script, '失败后重试应创建新脚本');
    script2.onload();
    const e2 = await rejection(p2);
    ok(e2, 'onload 但库未注册应拒绝');
    eq(e2.code, 'LIB_LOAD_FAILED');
    ok(e2.message.includes('未能初始化'));
    const p3 = s2.start();
    const head = env.dom.doc.head;
    const script3 = head.children[head.children.length - 1];
    ok(script3 && script3 !== script2, 'onload 失败后仍应允许再次加载');
    env.sandbox['anime4k-webgpu'] = makeFakeLib().lib;
    script3.onload();
    await p3;
    eq(env.gpuEnv.calls.adapters.length, 1, '库就绪后应继续启动');
    s2.stop();
    eq(env.gpuEnv.calls.destroy, 1);
  }
});

// =====================================================================
// P28-14 Session 运行期错误
// =====================================================================
await test('P28-14 Session 运行期错误：设备丢失/未捕获错误/绘制失败触发 stop 与 onError/onLost，且不重复回调', async () => {
  {
    const gpuEnv = makeGpuEnv(); const libPack = makeFakeLib();
    const env = makeSessionEnv({ gpuEnv, libPack });
    const errors = []; const losts = [];
    const s = new env.HG.Session(env.dom.video, env.dom.canvas, { mode: 'ModeA', scale: 2, onError: (e) => errors.push(e), onLost: (i) => losts.push(i) });
    await s.start();
    gpuEnv.lose({ reason: 'destroyed', message: 'device lost' });
    await flush(8);
    eq(s.stopped, true, '设备丢失应停止会话');
    eq(losts.length, 1, 'onLost 应回调一次');
    eq(plain(losts[0]).reason, 'destroyed', 'onLost 应收到丢失信息');
    eq(errors.length, 0, '设备丢失不应再回调 onError');
    eq(gpuEnv.calls.destroy, 1);
    eq(gpuEnv.calls.unconfigure, 1);
    s.stop();
    eq(gpuEnv.calls.destroy, 1, '丢失后 stop 幂等');
    env.dom.video.dispatch('seeked');
    await flush(2);
    eq(libPack.calls.passes, 1, '丢失后不得再绘制');
  }
  {
    const gpuEnv = makeGpuEnv();
    const env = makeSessionEnv({ gpuEnv });
    const errors = []; const losts = [];
    const s = new env.HG.Session(env.dom.video, env.dom.canvas, { mode: 'ModeA', scale: 2, onError: (e) => errors.push(e), onLost: (i) => losts.push(i) });
    await s.start();
    gpuEnv.emitUncaptured({ message: 'gpu boom' });
    await flush(2);
    eq(s.stopped, true, '未捕获错误应停止会话');
    eq(errors.length, 1, 'onError 应回调一次');
    eq(errors[0].code, 'WEBGPU_ERROR');
    eq(errors[0].message, 'gpu boom');
    eq(losts.length, 0);
    eq(gpuEnv.calls.destroy, 1);
    eq(gpuEnv.calls.unconfigure, 1);
    gpuEnv.emitUncaptured({ message: 'again' });
    await flush(2);
    eq(errors.length, 1, '停止后不再回调错误');
  }
  {
    const gpuEnv = makeGpuEnv();
    const env = makeSessionEnv({ gpuEnv });
    const errors = [];
    const s = new env.HG.Session(env.dom.video, env.dom.canvas, { mode: 'ModeA', scale: 2, onError: (e) => errors.push(e) });
    await s.start();
    gpuEnv.setSubmitError(new Error('submit failed'));
    env.dom.video.dispatch('seeked');
    await flush(8);
    eq(s.stopped, true, '绘制失败应停止会话');
    eq(errors.length, 1, '绘制失败应回调 onError 一次');
    eq(errors[0].message, 'submit failed');
    eq(gpuEnv.calls.destroy, 1);
    eq(gpuEnv.calls.unconfigure, 1);
    env.dom.video.dispatch('seeked');
    await flush(2);
    eq(errors.length, 1, '绘制失败停止后不再回调');
  }
});

// =====================================================================
// P28-15 Session stop 竞态
// =====================================================================
await test('P28-15 Session stop 竞态：等待视频/等待库/等待设备/首帧绘制中停止都能拒绝且不再继续初始化', async () => {
  {
    const clock = makeClock();
    const env = makeSessionEnv({ video: { w: 0, h: 0, readyState: 0 }, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
    const s = new env.HG.Session(env.dom.video, env.dom.canvas, { mode: 'ModeA', scale: 2 });
    const p = s.start();
    await flush(4);
    eq(clock.pending(), 1, '视频未就绪应轮询等待');
    s.stop();
    clock.runAll();
    const e = await rejection(p);
    ok(e, '等待视频时停止应拒绝');
    eq(e.code, 'ABORTED');
    eq(env.gpuEnv.calls.adapters.length, 0, '停止后不应请求适配器');
    eq(env.dom.video.listenerCount('error'), 0, '停止后应清理等待用的 error 监听');
    eq(clock.pending(), 0, '停止后不应遗留轮询定时器');
  }
  {
    const env = makeSessionEnv({ noLib: true });
    const s = new env.HG.Session(env.dom.video, env.dom.canvas, { mode: 'ModeA', scale: 2 });
    const p = s.start();
    const script = env.dom.doc.head.children[0];
    s.stop();
    env.sandbox['anime4k-webgpu'] = makeFakeLib().lib;
    script.onload();
    const e = await rejection(p);
    ok(e, '等待库时停止应拒绝');
    eq(e.code, 'ABORTED');
    eq(env.gpuEnv.calls.adapters.length, 0);
    eq(s.stopped, true);
    s.stop();
  }
  {
    const gpuEnv = makeGpuEnv({ deviceDeferred: true });
    const env = makeSessionEnv({ gpuEnv });
    const s = new env.HG.Session(env.dom.video, env.dom.canvas, { mode: 'ModeA', scale: 2 });
    const p = s.start();
    await flush(4);
    eq(gpuEnv.calls.deviceRequests, 1, '应已请求设备');
    s.stop();
    gpuEnv.resolveDevice();
    const e = await rejection(p);
    ok(e, '等待设备时停止应拒绝');
    eq(e.code, 'ABORTED');
    eq(gpuEnv.calls.destroy, 1, '迟到的设备必须被销毁');
    eq(gpuEnv.calls.configure.length, 0, '停止后不得 configure');
  }
  {
    const gpuEnv = makeGpuEnv();
    let sessionRef = null;
    gpuEnv.setOnCopy(() => { if (sessionRef) sessionRef.stop(); });
    const env = makeSessionEnv({ gpuEnv });
    const s = new env.HG.Session(env.dom.video, env.dom.canvas, { mode: 'ModeA', scale: 2 });
    sessionRef = s;
    const e = await rejection(s.start());
    ok(e, '首帧拷贝中停止应拒绝');
    eq(e.code, 'ABORTED');
    eq(gpuEnv.calls.destroy, 1);
    eq(gpuEnv.calls.unconfigure, 1);
    eq(gpuEnv.calls.submits.length, 0, '停止后不得再提交 GPU 命令');
    eq(gpuEnv.calls.draws.length, 0, '停止后不得再 draw');
  }
  {
    const env = makeSessionEnv();
    const s = new env.HG.Session(env.dom.video, env.dom.canvas, { mode: 'ModeA', scale: 2 });
    eq(s.stop(), undefined, '未启动时 stop 应安全返回');
    s.stop();
    eq(s.stopped, true);
    const e = await rejection(s.start());
    ok(e, '已停止的会话不应再启动');
    eq(e.code, 'ABORTED');
    eq(env.gpuEnv.calls.adapters.length, 0);
  }
});

// =====================================================================
// P28-16 ImageBitmap 回退
// =====================================================================
await test('P28-16 帧拷贝回退：video 直拷失败时改用 ImageBitmap 并关闭，后续帧直接走回退路径', async () => {
  const gpuEnv = makeGpuEnv();
  const bitmaps = [];
  const env = makeSessionEnv({ gpuEnv, createImageBitmap: async (src) => { const bm = { src, closed: 0, close() { bm.closed += 1; } }; bitmaps.push(bm); return bm; } });
  gpuEnv.setCopyError(new Error('video copy unsupported'));
  const s = new env.HG.Session(env.dom.video, env.dom.canvas, { mode: 'ModeA', scale: 2 });
  await s.start();
  eq(gpuEnv.calls.copies.length, 2, '直拷失败后应改用 ImageBitmap 再拷一次');
  eq(gpuEnv.calls.copies[0].source.source, env.dom.video);
  eq(bitmaps.length, 1, '应创建一次 ImageBitmap');
  eq(bitmaps[0].src, env.dom.video, 'ImageBitmap 应来源于 video');
  eq(gpuEnv.calls.copies[1].source.source, bitmaps[0], '第二次拷贝应使用 ImageBitmap');
  eq(bitmaps[0].closed, 1, 'ImageBitmap 用完必须 close');
  eq(s.bitmapFallback, true, '应记住已启用回退');
  eq(gpuEnv.calls.submits.length, 1);
  eq(gpuEnv.calls.draws.length, 1);
  env.dom.video.dispatch('seeked');
  await flush(4);
  eq(gpuEnv.calls.copies.length, 3, '回退后不再尝试直接 video 拷贝');
  eq(bitmaps.length, 2);
  eq(bitmaps[1].closed, 1, '后续帧的 ImageBitmap 也必须 close');
  eq(gpuEnv.calls.submits.length, 2);
  s.stop();
  eq(gpuEnv.calls.destroy, 1);
});

// =====================================================================
// P28-17 sw.js 白名单与预缓存
// =====================================================================
function makeSwEnv() {
  const listeners = {};
  const store = new Map();
  const stats = { added: [], puts: [], fetched: [], opened: [], deleted: [], claims: 0, skipped: 0 };
  const keyOf = (x) => (typeof x === 'string' ? x : x.url);
  const makeRes = (url) => ({ status: 200, type: 'basic', ok: true, body: 'net:' + url, clone() { return makeRes(url); } });
  let handler = (url) => makeRes(url);
  const cache = {
    async put(req, res) { const k = keyOf(req); store.set(k, res); stats.puts.push(k); },
    async match(req) { return store.get(keyOf(req)); },
    async add(url) { stats.added.push(String(url)); store.set(String(url), makeRes(String(url))); },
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
    skipWaiting() { stats.skipped += 1; return Promise.resolve(); },
    clients: { claim() { stats.claims += 1; return Promise.resolve(); } },
  };
  const fetchImpl = (req) => { const url = typeof req === 'string' ? req : req.url; stats.fetched.push(url); return Promise.resolve(handler(url)); };
  const sandbox = { self, caches, fetch: fetchImpl, URL, console };
  vm.createContext(sandbox);
  vm.runInContext(SW_SRC, sandbox, { filename: 'sw.js' });
  const dispatch = (type, event) => { for (const fn of listeners[type] || []) fn(event); };
  function fireFetch(request) {
    let responded = null; const waits = [];
    dispatch('fetch', { request, respondWith(p) { responded = p; }, waitUntil(p) { waits.push(p); } });
    return { responded, waits };
  }
  return { store, stats, dispatch, fireFetch, setHandler(h) { handler = h; } };
}
function swReq(url, opts) {
  opts = opts || {};
  const hdr = new Set((opts.headers || []).map((h) => String(h).toLowerCase()));
  return { url, method: opts.method || 'GET', mode: opts.mode || 'cors', headers: { has: (h) => hdr.has(String(h).toLowerCase()) } };
}

await test('P28-17 sw.js 白名单：PRECACHE 不含大库，大库允许运行时缓存并离线回落，未知路径/Range/非 GET 不接管', async () => {
  const preStart = SW_SRC.indexOf('const PRECACHE = [');
  const preEnd = SW_SRC.indexOf('];', preStart);
  ok(preStart >= 0 && preEnd > preStart, 'sw.js 应声明 PRECACHE');
  ok(!SW_SRC.slice(preStart, preEnd + 2).includes('anime4k'), 'PRECACHE 不应包含超分大库');
  const spStart = SW_SRC.indexOf('const STATIC_PATHS = new Set([');
  const spEnd = SW_SRC.indexOf(']);', spStart);
  ok(spStart >= 0 && spEnd > spStart, 'sw.js 应声明 STATIC_PATHS');
  ok(SW_SRC.slice(spStart, spEnd + 3).includes("'" + LIB_URL + "'"), 'STATIC_PATHS 白名单应包含超分大库');
  const env = makeSwEnv();
  let waits = [];
  env.dispatch('install', { waitUntil(p) { waits.push(p); } });
  await Promise.all(waits);
  ok(env.stats.added.includes('/enhance.js'), '安装应预缓存 enhance.js');
  ok(env.stats.added.includes('/app.js') && env.stats.added.includes('/style.css') && env.stats.added.includes('/index.html'), '安装应预缓存核心前端资源');
  ok(!env.stats.added.includes(LIB_URL), '安装不应预缓存超分大库');
  ok(!env.store.has(LIB_URL), '安装后缓存中不应出现超分大库');
  eq(env.stats.skipped, 1, '安装后应 skipWaiting');
  let r = env.fireFetch(swReq('https://hg.test' + LIB_URL));
  ok(r.responded, '大库在白名单内应进入网络优先缓存管线');
  const res = await r.responded;
  eq(res.status, 200);
  await Promise.all(r.waits);
  ok(env.store.has('https://hg.test' + LIB_URL), '大库运行时请求应写入缓存');
  eq(env.store.get('https://hg.test' + LIB_URL).body, 'net:https://hg.test' + LIB_URL);
  env.setHandler(() => { throw new Error('offline'); });
  r = env.fireFetch(swReq('https://hg.test' + LIB_URL));
  const offline = await r.responded;
  eq(offline.body, 'net:https://hg.test' + LIB_URL, '离线时应回落已缓存的大库');
  const before = env.stats.puts.length;
  for (const p of ['/vendor/anime4k-webgpu/extra.js', '/vendor/anime4k-webgpu/index.js.map', '/vendor/anime4k-webgpu/', '/vendor/anime4k-webgpu/index.js/extra', '/vendor/other.js', '/api/me/export', '/health']) {
    eq(env.fireFetch(swReq('https://hg.test' + p)).responded, null, '正向白名单外/接口路径不应被接管: ' + p);
  }
  eq(env.fireFetch(swReq('https://hg.test' + LIB_URL, { headers: ['range'] })).responded, null, '带 Range 的大库请求不应被缓存接管');
  eq(env.fireFetch(swReq('https://hg.test' + LIB_URL, { method: 'POST' })).responded, null, '非 GET 不应被接管');
  eq(env.fireFetch(swReq('https://cdn.example' + LIB_URL)).responded, null, '跨域请求不应被接管');
  eq(env.stats.puts.length, before, '被放行的请求不得写入缓存');
});

// =====================================================================
// 汇总
// =====================================================================
if (failures.length) {
  for (const item of failures) console.log('  - ' + item);
  console.log('FAIL p28-superres: ' + failures.length + ' failed, ' + passed + ' passed, ' + assertions + ' assertions');
  process.exit(1);
}
console.log('PASS p28-superres: ' + assertions + ' assertions');
