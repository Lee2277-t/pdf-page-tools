/* 引擎按需加载：首屏只带界面外壳，pdf.js / pdf-lib / JSZip 与三个格式引擎等到真正要
   处理文件时再取。单一事实来源是 index.html 里的 script[type="text/plain"][data-pt-src]
   占位——托管版按 src 拉文件，单文件构建（build_single.py）把同一批占位填成内联代码，
   所以 file:// 双击打开时不需要任何网络请求，也就不存在跨协议的 Worker / 模块问题。 */
(function (global) {
  'use strict';
  var PT = (global.PT = global.PT || {});
  var doc = global.document;
  var isInline = (function () {
    var m = doc.querySelector('meta[name="pt-inline"]');
    return !!(m && m.getAttribute('content') === '1');
  })();
  /* 只有 http(s) 才让 pdf.js 起真 Worker；file:// 与桌面版的 pt:// 沿用「主线程 fake worker」，
     与改造前的行为和兼容性完全一致。 */
  var canUseRealWorker = /^https?:$/.test(global.location.protocol);
  var SEL = 'script[type="text/plain"][data-pt-src]';
  var collected = false;
  var groups = {};      // 组名 -> [{src, inlineOnly}]
  var nodes = {};       // src -> 承载代码的 script 元素
  var loaded = {};
  var pending = {};

  var readyP = null;
  function whenReady() {
    if (doc.readyState !== 'loading') return Promise.resolve();
    return readyP || (readyP = new Promise(function (res) {
      doc.addEventListener('DOMContentLoaded', function () { res(); });
    }));
  }

  function collect() {
    if (collected || doc.readyState === 'loading') return;
    collected = true;
    var list = doc.querySelectorAll(SEL);
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      var src = el.getAttribute('data-pt-src');
      var names = (el.getAttribute('data-pt-group') || 'core').split(/\s+/);
      var inlineOnly = el.hasAttribute('data-pt-inline-only');
      nodes[src] = el;
      for (var j = 0; j < names.length; j++) {
        var g = names[j];
        if (!g) continue;
        (groups[g] = groups[g] || []).push({ src: src, inlineOnly: inlineOnly });
      }
    }
  }

  function inject(code, src) {
    /* 用内联 script 执行而不是 eval：脚本级 strict 模式与顶层 var 的可见性跟普通 <script>
       完全一致，pdf-lib / pdf.js 这些 UMD 包才会照常挂到 window 上。 */
    var el = doc.createElement('script');
    el.setAttribute('data-pt-loaded', src);
    el.textContent = code;
    doc.head.appendChild(el);
  }

  function loadOne(item) {
    var src = item.src;
    if (loaded[src]) return Promise.resolve();
    if (pending[src]) return pending[src];
    if (isInline) {
      var node = nodes[src];
      var code = node && node.textContent;
      if (!code || !code.trim()) {
        return Promise.reject(new Error('单文件里没有内联 『' + src + '』，无法离线使用'));
      }
      pending[src] = Promise.resolve().then(function () {
        inject(code, src);
        loaded[src] = true;
      });
      return pending[src];
    }
    pending[src] = new Promise(function (resolve, reject) {
      var el = doc.createElement('script');
      el.src = src;
      el.async = false;
      el.onload = function () { loaded[src] = true; resolve(); };
      el.onerror = function () { reject(new Error('引擎文件没能加载：' + src + '（检查网络后刷新重试）')); };
      doc.head.appendChild(el);
    });
    return pending[src];
  }

  /* 站点（http）交给 pdf.js 自己拉真 Worker；单文件和桌面版走 fake worker。 */
  function afterPdf() {
    if (!global.pdfjsLib) return;
    if (PT.initPdfjs) PT.initPdfjs(global.pdfjsLib);
    if (!isInline && canUseRealWorker) {
      global.pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
    }
  }

  function loadGroup(name) {
    return whenReady().then(function () { return loadGroupNow(name); });
  }

  function loadGroupNow(name) {
    collect();
    var key = 'group:' + name;
    if (loaded[key]) return Promise.resolve();
    if (pending[key]) return pending[key];
    var list = (groups[name] || []).slice();
    if (!list.length) return Promise.reject(new Error('没有这个引擎组：' + name));
    var seq = Promise.resolve();
    list.forEach(function (item) {
      seq = seq.then(function () {
        /* 单文件里内嵌的 worker 只在「起不了真 Worker」时才注入 */
        if (item.inlineOnly && !isInline && canUseRealWorker) return null;
        return loadOne(item);
      });
    });
    pending[key] = seq.then(function () {
      loaded[key] = true;
      if (name === 'pdf') afterPdf();
    });
    return pending[key];
  }

  function ensureFor(kind) {
    return kind === 'docx' || kind === 'pptx' ? loadGroup(kind) : loadGroup('pdf');
  }

  PT.ensureGroup = loadGroup;
  PT.ensureFor = ensureFor;

  /* 占位就在本文件后面，DOM 解析完再收集；loadGroup 里还会兜一次。 */
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', collect);
  else collect();
})(window);
