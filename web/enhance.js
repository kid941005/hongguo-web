/* hongguo-web 可选的客户端 Anime4K 超分（WebGPU）。
 *
 * 技术来源：Anime4K-WebGPU 的 MIT 许可发行包 anime4k-webgpu@1.0.0。本文件是该 MIT
 * 库的独立适配器（渲染循环部分改写自其 renderer，增加可停止、画布叠层和错误回收），
 * 不包含 MoonTVPlus（CC BY-NC-SA 4.0）的源代码。
 * 仅做空间超分，不做运动估计/补帧，不改变视频帧率。浏览器需支持 WebGPU 且为安全上下文。
 */
(function (global) {
  'use strict';

  var LIB_URL = '/vendor/anime4k-webgpu/index.js';
  var MODES = ['ModeA', 'ModeB', 'ModeC', 'ModeAA', 'ModeBB', 'ModeCA'];
  var SCALES = [1.5, 2, 3, 4];
  var MODE_LABELS = {
    ModeA: 'A 轻量', ModeB: 'B 均衡', ModeC: 'C 增强',
    ModeAA: 'AA 细节', ModeBB: 'BB 细节', ModeCA: 'CA 细节',
  };
  var STORE_ENABLED = 'hg_sr_enabled', STORE_MODE = 'hg_sr_mode', STORE_SCALE = 'hg_sr_scale';
  var libraryPromise = null;

  function superError(code, message) {
    var e = new Error(message || code);
    e.code = code;
    return e;
  }

  function loadLibrary() {
    if (global['anime4k-webgpu']) return Promise.resolve(global['anime4k-webgpu']);
    if (libraryPromise) return libraryPromise;
    if (typeof document === 'undefined') return Promise.reject(superError('LIB_LOAD_FAILED', '缺少浏览器文档环境'));
    libraryPromise = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = LIB_URL;
      s.async = true;
      s.setAttribute('data-hg-sr-lib', '1');
      s.onload = function () {
        if (global['anime4k-webgpu']) resolve(global['anime4k-webgpu']);
        else {
          libraryPromise = null;
          if (s.parentNode) s.parentNode.removeChild(s);
          reject(superError('LIB_LOAD_FAILED', '超分组件未能初始化'));
        }
      };
      s.onerror = function () {
        libraryPromise = null;
        if (s.parentNode) s.parentNode.removeChild(s);
        reject(superError('LIB_LOAD_FAILED', '超分组件加载失败'));
      };
      document.head.appendChild(s);
    });
    return libraryPromise;
  }

  // 以下两个 WGSL 小程序来自 MIT 的 Anime4K-WebGPU renderer，用于把处理后的纹理绘制到画布。
  var QUAD_WGSL = [
    'struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32>, };',
    '@vertex fn vert_main(@builtin(vertex_index) i: u32) -> VSOut {',
    '  var p = array<vec2<f32>, 6>(vec2(1.0, 1.0), vec2(1.0, -1.0), vec2(-1.0, -1.0), vec2(1.0, 1.0), vec2(-1.0, -1.0), vec2(-1.0, 1.0));',
    '  var t = array<vec2<f32>, 6>(vec2(1.0, 0.0), vec2(1.0, 1.0), vec2(0.0, 1.0), vec2(1.0, 0.0), vec2(0.0, 1.0), vec2(0.0, 0.0));',
    '  var o: VSOut; o.pos = vec4<f32>(p[i], 0.0, 1.0); o.uv = t[i]; return o;',
    '}',
  ].join('\n');
  var SAMPLE_WGSL = [
    '@group(0) @binding(1) var s: sampler;',
    '@group(0) @binding(2) var tex: texture_2d<f32>;',
    '@fragment fn main(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> { return textureSampleLevel(tex, s, uv, 0.0); }',
  ].join('\n');

  function waitForVideoFrame(video, session) {
    if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      var timer = 0;
      function done() { cleanup(); resolve(); }
      function fail() { cleanup(); reject(superError('VIDEO_NOT_READY', '视频尚未就绪')); }
      var deadline = Date.now() + 20000;
      function poll() {
        if (session.stopped) { cleanup(); reject(superError('ABORTED', '已停止')); return; }
        if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) done();
        else if (Date.now() >= deadline) { cleanup(); reject(superError('VIDEO_NOT_READY', '等待视频画面超时')); }
        else timer = setTimeout(poll, 40);
      }
      function cleanup() { clearTimeout(timer); video.removeEventListener('error', fail); }
      video.addEventListener('error', fail);
      timer = setTimeout(poll, 40);
    });
  }

  /** 一次超分渲染会话。构造后调用 start()；stop() 可随时调用，幂等。 */
  function Session(video, canvas, options) {
    this.video = video;
    this.canvas = canvas;
    this.options = options || {};
    this.stopped = false;
    this.device = null;
    this.context = null;
    this.rvfc = 0;
    this.raf = 0;
    this.drawing = false;
    this.bitmapFallback = false;
    this.width = 0;
    this.height = 0;
    this.lastFrameAt = 0;
    this._onSeek = null;
  }

  Session.prototype.start = async function () {
    var self = this, video = this.video, canvas = this.canvas, opts = this.options;
    if (!global.navigator || !navigator.gpu) throw superError('WEBGPU_UNAVAILABLE', '当前浏览器不支持 WebGPU');
    var lib = await loadLibrary();
    if (this.stopped) throw superError('ABORTED', '已停止');
    await waitForVideoFrame(video, this);
    if (this.stopped) throw superError('ABORTED', '已停止');
    var w = video.videoWidth, h = video.videoHeight;
    if (!(w > 0 && h > 0)) throw superError('VIDEO_NOT_READY', '视频尺寸尚未就绪');
    if (SCALES.indexOf(opts.scale) < 0 || MODES.indexOf(opts.mode) < 0) throw superError('BAD_OPTIONS', '无效的超分参数');
    var adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) adapter = await navigator.gpu.requestAdapter();
    if (this.stopped) throw superError('ABORTED', '已停止');
    if (!adapter) throw superError('WEBGPU_NO_ADAPTER', '没有可用的 WebGPU 显卡适配器');
    var device = await adapter.requestDevice();
    this.device = device;
    try {
    if (this.stopped) { try { device.destroy(); } catch (e) {} throw superError('ABORTED', '已停止'); }
    var limit = device.limits && device.limits.maxTextureDimension2D ? device.limits.maxTextureDimension2D : 8192;
    var tw = Math.max(1, Math.round(w * opts.scale)), th = Math.max(1, Math.round(h * opts.scale));
    if (tw > limit || th > limit) throw superError('WEBGPU_TARGET_TOO_LARGE', '放大后 ' + tw + '×' + th + ' 超过当前显卡上限 ' + limit);
    var Mode = lib[opts.mode];
    if (typeof Mode !== 'function') throw superError('LIB_LOAD_FAILED', '超分算法不可用：' + opts.mode);
    this.width = w; this.height = h; this.targetWidth = tw; this.targetHeight = th;
    if (typeof device.lost && device.lost.then) {
      device.lost.then(function (info) {
        if (self.stopped) return;
        self.stop();
        if (typeof opts.onLost === 'function') opts.onLost(info || {});
      });
    }
    device.addEventListener && device.addEventListener('uncapturederror', function (ev) {
      if (self.stopped) return;
      self.stop();
      if (typeof opts.onError === 'function') opts.onError(superError('WEBGPU_ERROR', (ev.error && ev.error.message) || 'WebGPU 渲染错误'));
    });
    canvas.width = tw; canvas.height = th;
    var ctx = canvas.getContext('webgpu');
    if (!ctx) throw superError('WEBGPU_UNAVAILABLE', '画布不支持 WebGPU');
    var format = navigator.gpu.getPreferredCanvasFormat();
    ctx.configure({ device: device, format: format, alphaMode: 'opaque' });
    this.context = ctx;
    this.inputTexture = device.createTexture({
      label: 'hg-sr-video-frame', size: [w, h, 1], format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    var preset = new Mode({ device: device, inputTexture: this.inputTexture, nativeDimensions: { width: w, height: h }, targetDimensions: { width: tw, height: th } });
    if (!preset || typeof preset.pass !== 'function' || typeof preset.getOutputTexture !== 'function') throw superError('LIB_LOAD_FAILED', '超分管线初始化失败');
    this.pipelines = [preset];
    var bgl = device.createBindGroupLayout({ label: 'hg-sr-present-bgl', entries: [
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: {} },
    ] });
    this.renderPipeline = device.createRenderPipeline({
      label: 'hg-sr-present', layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
      vertex: { module: device.createShaderModule({ code: QUAD_WGSL }), entryPoint: 'vert_main' },
      fragment: { module: device.createShaderModule({ code: SAMPLE_WGSL }), entryPoint: 'main', targets: [{ format: format }] },
      primitive: { topology: 'triangle-list' },
    });
    this.bindGroup = device.createBindGroup({ layout: bgl, entries: [
      { binding: 1, resource: device.createSampler({ magFilter: 'linear', minFilter: 'linear' }) },
      { binding: 2, resource: preset.getOutputTexture().createView() },
    ] });
    if (this.stopped) throw superError('ABORTED', '已停止');
    await this._drawFrame();
    if (this.stopped) throw superError('ABORTED', '已停止');
    this._onSeek = function () { if (!self.stopped && !self.drawing) self._drawFrame().catch(function (e) { self._fail(e); }); };
    video.addEventListener('seeked', this._onSeek);
    this._schedule();
    } catch (e) { this.stop(); throw e; }
  };

  Session.prototype._schedule = function () {
    var self = this;
    if (this.stopped) return;
    if (typeof this.video.requestVideoFrameCallback === 'function') {
      this.rvfc = this.video.requestVideoFrameCallback(function () { self.rvfc = 0; self._tick(); });
    } else {
      this.raf = global.requestAnimationFrame(function () { self.raf = 0; self._tick(); });
    }
  };

  Session.prototype._tick = function () {
    if (this.stopped) return;
    this._schedule();
    if (this.drawing || this.video.readyState < 2) return;
    this._drawFrame().catch(this._fail.bind(this));
  };

  Session.prototype._copyFrame = async function () {
    try {
      if (this.bitmapFallback) throw new Error('bitmap fallback');
      this.device.queue.copyExternalImageToTexture({ source: this.video }, { texture: this.inputTexture }, [this.width, this.height]);
      return;
    } catch (e) {
      // 部分 WebGPU 实现不支持直接从 DOM video 拷入纹理；改用 ImageBitmap 中转。
      if (!this.bitmapFallback) this.bitmapFallback = true;
    }
    var bitmap = await createImageBitmap(this.video);
    try {
      if (!this.stopped) this.device.queue.copyExternalImageToTexture({ source: bitmap }, { texture: this.inputTexture }, [this.width, this.height]);
    } finally { bitmap.close(); }
  };

  Session.prototype._drawFrame = async function () {
    if (this.stopped) return;
    this.drawing = true;
    try {
      await this._copyFrame();
      if (this.stopped) return;
      var encoder = this.device.createCommandEncoder({ label: 'hg-sr-frame' });
      for (var i = 0; i < this.pipelines.length; i += 1) this.pipelines[i].pass(encoder);
      var pass = encoder.beginRenderPass({ colorAttachments: [{
        view: this.context.getCurrentTexture().createView(), clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store',
      }] });
      pass.setPipeline(this.renderPipeline);
      pass.setBindGroup(0, this.bindGroup);
      pass.draw(6);
      pass.end();
      this.device.queue.submit([encoder.finish()]);
      this.lastFrameAt = Date.now();
    } finally { this.drawing = false; }
  };

  Session.prototype._fail = function (error) {
    if (this.stopped) return;
    this.stop();
    if (typeof this.options.onError === 'function') this.options.onError(error);
  };

  Session.prototype.stop = function () {
    if (this.stopped) return;
    this.stopped = true;
    try { if (this.rvfc && this.video.cancelVideoFrameCallback) this.video.cancelVideoFrameCallback(this.rvfc); } catch (e) {}
    if (this.raf) { try { cancelAnimationFrame(this.raf); } catch (e) {} }
    if (this._onSeek) { try { this.video.removeEventListener('seeked', this._onSeek); } catch (e) {} }
    try { if (this.context && this.context.unconfigure) this.context.unconfigure(); } catch (e) {}
    try { if (this.device) this.device.destroy(); } catch (e) {}
  };

  global.HGSuperRes = { Session: Session, MODES: MODES.slice(), SCALES: SCALES.slice(), MODE_LABELS: MODE_LABELS, LIB_URL: LIB_URL };

  // ----- 播放器 UI：仅在 WebGPU 安全上下文可用时出现；默认关闭，用户选择记忆在本机 localStorage。 -----
  function initUI(opts) {
    opts = opts || {};
    var notify = typeof opts.notify === 'function' ? opts.notify : function () {};
    var onMenuChange = typeof opts.onMenuChange === 'function' ? opts.onMenuChange : null;
    var $ = function (id) { return document.getElementById(id); };
    var video = $('video'), canvas = $('videoSr'), wrap = $('srWrap'), btn = $('btnSuperRes'), label = $('srLabel'), menu = $('srMenu');
    if (!video || !canvas || !wrap || !btn || !label || !menu) return null;
    // 隐藏时不保留浏览器默认的 300×150 背板存储；真正启用后再扩展为目标尺寸。
    canvas.width = 1; canvas.height = 1;
    var storage = null;
    try { storage = global.localStorage; } catch (e) {}
    function read(k, d) { try { var v = storage && storage.getItem(k); return v == null ? d : v; } catch (e) { return d; } }
    function write(k, v) { try { if (storage) storage.setItem(k, String(v)); } catch (e) {} }
    var capable = !!(typeof navigator !== 'undefined' && navigator.gpu && global.isSecureContext !== false);
    var enabled = read(STORE_ENABLED, '0') === '1' && capable;
    var mode = MODES.indexOf(read(STORE_MODE, 'ModeA')) >= 0 ? read(STORE_MODE, 'ModeA') : 'ModeA';
    var scale = SCALES.indexOf(Number(read(STORE_SCALE, '2'))) >= 0 ? Number(read(STORE_SCALE, '2')) : 2;
    var session = null, token = 0, status = enabled ? 'starting' : 'off', errorMessage = '';
    var menuOpen = false;
    if (!capable) enabled = false;

    function friendly(e) {
      var c = e && e.code;
      if (c === 'LIB_LOAD_FAILED') return '超分组件加载失败，请检查网络后重试';
      if (c === 'WEBGPU_UNAVAILABLE') return '当前浏览器或连接不支持 WebGPU（需 HTTPS 或 localhost）';
      if (c === 'WEBGPU_NO_ADAPTER') return '没有可用的 WebGPU 显卡适配器';
      if (c === 'WEBGPU_TARGET_TOO_LARGE') return e.message || '放大后的分辨率超过当前显卡上限';
      if (c === 'WEBGPU_DEVICE_LOST') return '图形设备丢失，超分已停止';
      if (c === 'VIDEO_NOT_READY') return e.message || '视频尚未就绪';
      return (e && e.message) ? String(e.message).slice(0, 160) : '超分渲染失败';
    }
    function isPlayerOpen() { var p = $('player'); return !!p && !p.classList.contains('hidden'); }
    function setActive(active) {
      canvas.classList.toggle('hidden', !active);
      video.classList.toggle('sr-source', !!active);
      var stage = $('pStage'); if (stage) stage.classList.toggle('sr-active', !!active);
    }
    function paint() {
      wrap.classList.toggle('hidden', !capable);
      btn.classList.toggle('on', status === 'active');
      btn.classList.toggle('starting', status === 'starting');
      btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
      btn.setAttribute('aria-busy', status === 'starting' ? 'true' : 'false');
      label.textContent = status === 'active' ? '超分 ' + scale + '×' : status === 'starting' ? '超分…' : '超分';
      btn.title = 'Anime4K 超分（WebGPU）：仅提升渲染清晰度，不补帧、不改变帧率';
      var tg = $('srToggle'); if (tg) { tg.textContent = enabled ? '已开启' : '已关闭'; tg.classList.toggle('on', enabled); tg.setAttribute('aria-pressed', enabled ? 'true' : 'false'); }
      var mEls = menu.querySelectorAll('[data-sr-mode]');
      for (var i = 0; i < mEls.length; i += 1) { var mOn = mEls[i].getAttribute('data-sr-mode') === mode; mEls[i].classList.toggle('on', mOn); mEls[i].setAttribute('aria-checked', mOn ? 'true' : 'false'); mEls[i].tabIndex = mOn ? 0 : -1; }
      var sEls = menu.querySelectorAll('[data-sr-scale]');
      for (var j = 0; j < sEls.length; j += 1) { var sOn = Number(sEls[j].getAttribute('data-sr-scale')) === scale; sEls[j].classList.toggle('on', sOn); sEls[j].setAttribute('aria-checked', sOn ? 'true' : 'false'); sEls[j].tabIndex = sOn ? 0 : -1; }
      var hint = $('srHint');
      if (hint) hint.textContent = status === 'active' ? ('运行中 ' + session.width + '×' + session.height + ' → ' + session.targetWidth + '×' + session.targetHeight + ' · ' + mode + ' · ' + scale + '×')
        : status === 'starting' ? '正在初始化 WebGPU 超分管线…' : enabled ? '等待视频就绪…' : '关闭 · 仅提升画面细节，不插帧，不改变片源码率与帧率';
      if (menuOpen) positionMenu();
    }
    function stopSession() { if (session) { var s = session; session = null; s.stop(); } }
    function resetInactive() { setActive(false); canvas.width = 1; canvas.height = 1; }
    function disableOnError(e) {
      // 渲染错误、离线组件加载失败和视频错误都可能是暂时的：停止本次会话并显示原因，
      // 但不覆盖用户显式保存的开启偏好。刷新页面或再次点开启可重试，避免一次抖动永久关闭。
      errorMessage = friendly(e); enabled = false; status = 'off'; stopSession(); resetInactive(); paint(); notify('超分已停止：' + errorMessage);
    }
    async function apply(reason) {
      var my = ++token;
      stopSession(); resetInactive();
      if (!enabled) { status = 'off'; paint(); return; }
      if (!capable) { enabled = false; status = 'off'; write(STORE_ENABLED, '0'); paint(); return; }
      if (!isPlayerOpen()) { status = 'starting'; paint(); return; }
      var w = video.videoWidth, h = video.videoHeight;
      if (!w || !h) { status = 'starting'; paint(); return; }
      status = 'starting'; errorMessage = ''; paint();
      var s = new Session(video, canvas, { mode: mode, scale: scale,
        onLost: function () { if (my !== token || !enabled) return; var err = superError('WEBGPU_DEVICE_LOST', '图形设备丢失，超分已停止'); disableOnError(err); },
        onError: function (e) { if (my !== token || !enabled) return; disableOnError(e); },
      });
      session = s;
      try {
        await s.start();
        if (my !== token || session !== s || !enabled) { s.stop(); if (session === s) session = null; return; }
        status = 'active'; setActive(true); paint();
      } catch (e) {
        if (my !== token) return;
        if (session === s) session = null;
        s.stop();
        if (!enabled || e.code === 'ABORTED') return;
        disableOnError(e);
      }
    }
    // 固定定位到实际视口并夹紧边界：窄至 280px 不裁掉左侧，矮视口优先完整显示，放不下时菜单内部滚动。
    function positionMenu() {
      var r = typeof btn.getBoundingClientRect === 'function' ? btn.getBoundingClientRect() : { left: 0, top: 0, right: 0, bottom: 0 };
      var vw = global.innerWidth || document.documentElement.clientWidth || 320;
      var vh = global.innerHeight || document.documentElement.clientHeight || 568;
      var mw = menu.offsetWidth || 256, mh = menu.offsetHeight || 300, pad = 12;
      var left = Math.max(pad, Math.min(r.right - mw, vw - pad - mw));
      var below = r.bottom + 8, top = below;
      if (top + mh > vh - pad) {
        var above = r.top - 8 - mh;
        top = above >= pad ? above : Math.max(pad, Math.min(below, vh - pad - mh));
      }
      menu.style.left = Math.round(left) + 'px';
      menu.style.top = Math.round(top) + 'px';
    }
    function setMenuOpen(next) {
      if (menuOpen === next) { if (next) paint(); return; }
      menuOpen = next; menu.classList.toggle('hidden', !menuOpen); btn.setAttribute('aria-expanded', menuOpen ? 'true' : 'false');
      // 暂停播放器控制层自动淡出，避免用户正在调设置时菜单自己消失。
      if (onMenuChange) { try { onMenuChange(menuOpen); } catch (e) {} }
      if (menuOpen) {
        paint();
        // 打开面板后把焦点带到当前模式；方向键直接切换，播放器快捷键不会误触。
        var selected = menu.querySelector('[data-sr-mode="' + mode + '"]');
        if (selected && typeof selected.focus === 'function') {
          try { selected.focus({ preventScroll: true }); } catch (err) { try { selected.focus(); } catch (e2) {} }
        }
      }
    }
    function closeMenu() { setMenuOpen(false); }
    function toggleMenu() { setMenuOpen(!menuOpen); }
    btn.addEventListener('click', function (e) { e.stopPropagation(); toggleMenu(); });
    menu.addEventListener('click', function (e) { e.stopPropagation(); });
    // 点击菜单里的说明文字/空白处不应把焦点丢到 body；否则菜单看似开着，方向键与 M 会落到全局播放器快捷键。
    menu.addEventListener('mousedown', function (e) {
      var t = e.target;
      if (t && t.closest && t.closest('button')) return;
      if (e.preventDefault) e.preventDefault();
    });
    // 若键盘 Tab 等方式确实把焦点移出了整个控件，菜单一并关闭，让剩余按键按普通播放器行为处理。
    wrap.addEventListener('focusout', function (e) {
      if (!menuOpen) return;
      var next = e.relatedTarget;
      if (next && !wrap.contains(next)) closeMenu();
    });
    document.addEventListener('click', function (e) { if (menuOpen && !wrap.contains(e.target)) closeMenu(); }, true);
    document.addEventListener('keydown', function (e) {
      if (!menuOpen) return;
      if (e.key === 'Escape') { closeMenu(); try { btn.focus({ preventScroll: true }); } catch (err) { try { btn.focus(); } catch (e2) {} } e.stopPropagation(); e.preventDefault(); return; }
      // 焦点在设置面板内时，方向键、空格和播放器字母快捷键由控件消费，不能同时跳进度、静音或切集。
      if (menu.contains(e.target) || e.target === btn) e.stopPropagation();
      // 导航必须在这里完成：文档 capture 的隔离先于按钮处理，若留给菜单冒泡处理键永远到不了控件。
      var t = e.target && e.target.closest ? e.target.closest('[data-sr-mode], [data-sr-scale]') : null;
      if (!t || !menu.contains(t)) return;
      var isMode = t.hasAttribute('data-sr-mode');
      var list = isMode ? MODES : ['1.5', '2', '3', '4'];
      var attr = isMode ? 'data-sr-mode' : 'data-sr-scale';
      var i = list.indexOf(t.getAttribute(attr)), next = -1;
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (i + 1) % list.length;
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (i - 1 + list.length) % list.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = list.length - 1;
      if (next < 0) return;
      e.preventDefault(); e.stopPropagation();
      var target = menu.querySelector('[' + attr + '="' + list[next] + '"]');
      if (target) { target.click(); try { target.focus({ preventScroll: true }); } catch (err) { target.focus(); } }
    }, true);
    $('srToggle').addEventListener('click', function () {
      if (enabled) { enabled = false; write(STORE_ENABLED, '0'); apply('toggle'); notify('超分已关闭'); return; }
      if (!capable) { notify('当前浏览器或连接不支持 WebGPU（需 HTTPS 或 localhost）'); return; }
      enabled = true; write(STORE_ENABLED, '1'); var p = apply('toggle');
      p.then(function () { if (status === 'active') notify('超分已开启：' + mode + ' · ' + scale + '×'); });
    });
    var mEls = menu.querySelectorAll('[data-sr-mode]');
    for (var i = 0; i < mEls.length; i += 1) mEls[i].addEventListener('click', function (e) { var next = e.currentTarget.getAttribute('data-sr-mode'); if (MODES.indexOf(next) < 0) return; mode = next; write(STORE_MODE, mode); if (enabled) apply('mode'); else paint(); });
    var sEls = menu.querySelectorAll('[data-sr-scale]');
    for (var j = 0; j < sEls.length; j += 1) sEls[j].addEventListener('click', function (e) { var next = Number(e.currentTarget.getAttribute('data-sr-scale')); if (SCALES.indexOf(next) < 0) return; scale = next; write(STORE_SCALE, String(scale)); if (enabled) apply('scale'); else paint(); });
    if (typeof global.addEventListener === 'function') global.addEventListener('resize', function () { if (menuOpen) positionMenu(); });
    video.addEventListener('loadedmetadata', function () { if (enabled) apply('metadata'); });
    video.addEventListener('resize', function () { if (enabled && session && (session.width !== video.videoWidth || session.height !== video.videoHeight)) apply('resize'); });
    video.addEventListener('emptied', function () { if (!enabled) return; token += 1; stopSession(); resetInactive(); status = 'starting'; paint(); });
    paint();
    // 播放器首次显示时，如果用户此前已启用则自动启动；关闭播放器时显式释放 GPU。
    function onShow() { if (enabled && !session) apply('show'); }
    var observer = typeof MutationObserver === 'function' ? new MutationObserver(function () { if (isPlayerOpen()) onShow(); else if (session) { token += 1; stopSession(); resetInactive(); status = 'starting'; } }) : null;
    var playerEl = $('player'); if (observer && playerEl) observer.observe(playerEl, { attributes: true, attributeFilter: ['class'] });
    if (isPlayerOpen()) onShow();
    var api = {
      getState: function () { return { supported: capable, enabled: enabled, status: status, mode: mode, scale: scale, active: status === 'active', error: errorMessage, canvas: { width: canvas.width, height: canvas.height }, deviceWidth: session ? session.width : 0, deviceHeight: session ? session.height : 0 }; },
      onPlayerClose: function () { closeMenu(); token += 1; stopSession(); resetInactive(); status = enabled ? 'starting' : 'off'; paint(); },
      onPlayerSource: function () { if (enabled) apply('source'); },
      closeMenu: closeMenu,
    };
    global.HGSuperResUI = api;
    return api;
  }

  global.HGSuperRes.initUI = initUI;
})(window);
