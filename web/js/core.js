/* 分页拆分工具 · 核心层：页码解析、拆分计划、文件命名、输出保存 */
(function (global) {
  'use strict';
  var PT = (global.PT = global.PT || {});

  /* ---------- 页码 / 范围解析 ---------- */
  /* 语法对齐 qpdf（业界最通用的一套）：
       3            第 3 页
       1-5          1 到 5
       7-3          倒着取 7,6,5,4,3
       z            最后一页      r1 最后一页、r3 倒数第 3 页
       5-          第 5 页到末页    -3 第 1 到 3 页     - 全部
       1-20:odd     按「已选中的位置」筛奇数位（注意不是页码奇偶）
       x3           从已选中的页里去掉第 3 页
       1-5,8,12     逗号继续选；分号 ; 才是「另存一份」
     兼容中文标点：，、；和空白都当分隔符。 */

  var RANGE_SEP = /[,，、\s]+/;       // 同一份内部的页 / 范围分隔
  var GROUP_SEP = /[;；\n\r]+/;      // 每段 = 一个输出文件

  function needTotal(raw) {
    throw new Error('「' + raw + '」要等读到文件页数后才能用');
  }

  function pageToken(raw, cap) {
    var s = String(raw).toLowerCase();
    if (s === 'z') return cap || needTotal(raw);
    var m = /^r(\d+)$/.exec(s);
    if (m) {
      if (!cap) needTotal(raw);
      var n = parseInt(m[1], 10);
      if (n < 1 || n > cap) throw new Error('「' + raw + '」超出了文件页数（共 ' + cap + ' 页）');
      return cap - n + 1;
    }
    if (!/^\d+$/.test(s)) throw new Error('无法识别的页码「' + raw + '」');
    return parseInt(s, 10);
  }

  // 单段解析："1-5,8,z,r2-1" → [1,2,3,4,5,8,20, ...]（顺序保留，可重复）
  PT.parsePageSpec = function (text, total) {
    var cap = (total && total > 0) ? total : 0;
    var out = [];
    var s = (text == null ? '' : String(text)).trim();
    if (!s) return out;
    var parts = s.split(RANGE_SEP).filter(Boolean);
    for (var i = 0; i < parts.length; i++) {
      var raw = parts[i], tok = raw.toLowerCase();
      var filter = null, exclude = false, k;
      var fm = /^(.*)[:：](odd|even|奇数|偶数)$/.exec(tok);
      if (fm) {
        tok = fm[1];
        filter = (fm[2] === 'odd' || fm[2] === '奇数') ? 'odd' : 'even';
        if (!tok) throw new Error('「' + raw + '」前面缺少页码');
      }
      if (tok.charAt(0) === 'x') { exclude = true; tok = tok.slice(1); }
      if (!tok) throw new Error('「' + raw + '」少了要排除的页码');
      var pages = [];
      if (/^(all|全部|全|-)$/.test(tok)) {
        if (!cap) needTotal(raw);
        for (k = 1; k <= cap; k++) pages.push(k);
      } else if (/^(odd|奇数|奇数页)$/.test(tok)) {
        if (!cap) needTotal(raw);
        for (k = 1; k <= cap; k += 2) pages.push(k);
      } else if (/^(even|偶数|偶数页)$/.test(tok)) {
        if (!cap) needTotal(raw);
        for (k = 2; k <= cap; k += 2) pages.push(k);
      } else {
        var m = /^([^-–—~至]*)[-–—~至]([^-–—~至]*)$/.exec(tok);
        if (m) {
          var a = m[1] ? pageToken(m[1], cap) : 1;
          var b;
          if (m[2]) b = pageToken(m[2], cap);
          else { if (!cap) needTotal(raw); b = cap; }
          if (cap) {
            a = Math.max(1, Math.min(cap, a));
            b = Math.max(1, Math.min(cap, b));
          }
          var step = a <= b ? 1 : -1;
          for (k = a; step > 0 ? k <= b : k >= b; k += step) pages.push(k);
        } else if (/^(z|r\d+)$/.test(tok)) {
          pages.push(pageToken(tok, cap));
        } else if (/^\d+$/.test(tok)) {
          k = parseInt(tok, 10);
          if (!cap || (k >= 1 && k <= cap)) pages.push(k);
        } else {
          throw new Error('无法识别的页码写法「' + raw + '」，请用 1-5,8,10-12 / 7-3 / z / r1 这种格式');
        }
      }
      if (exclude) {
        var kill = {};
        for (k = 0; k < pages.length; k++) kill[pages[k]] = true;
        out = out.filter(function (p) { return !kill[p]; });
      } else {
        out = out.concat(pages);
      }
      // qpdf 的 :odd / :even 筛的是「已选中列表里的位置」，不是页码本身
      if (filter) {
        var want = filter === 'odd';
        out = out.filter(function (_, idx) { return ((idx + 1) % 2 === 1) === want; });
      }
    }
    return out;
  };

  // "1-5, 8, 10-12" / "5-" / "z" / "7-3" → [[1,5],[8,8],[10,12]]（排序、合并相邻、裁剪越界）
  PT.parseRanges = function (text, total) {
    var s = (text == null ? '' : String(text)).trim();
    if (!s) return [];
    // 分号在这里也当普通分隔符：本函数只关心「哪些页」，不关心分几份
    var pages = PT.parsePageSpec(s.replace(/[;；\n\r]+/g, ','), total);
    pages.sort(function (a, b) { return a - b; });
    var out = [];
    for (var i = 0; i < pages.length; i++) {
      var last = out[out.length - 1];
      if (last && pages[i] <= last[1] + 1) last[1] = Math.max(last[1], pages[i]);
      else out.push([pages[i], pages[i]]);
    }
    return out;
  };

  // 分段解析："1-3;5;z;8-10" → [[1,2,3],[5],[末页],[8,9,10]]
  // 每一段会被拆成一个文件，相邻的两段不会自动合并（用户写了 1-3;4-6 就是想要两份）
  PT.parseRangeGroups = function (text, total) {
    var s = (text == null ? '' : String(text)).trim();
    if (!s) return [];
    var groups = s.split(GROUP_SEP), out = [];
    for (var i = 0; i < groups.length; i++) {
      if (!groups[i].trim()) continue;
      var pages = PT.parsePageSpec(groups[i], total), uniq = [];
      for (var j = 0; j < pages.length; j++) if (uniq.indexOf(pages[j]) < 0) uniq.push(pages[j]);
      if (uniq.length) out.push(uniq);
    }
    return out;
  };

  PT.normalizeRanges = function (ranges, total) {
    var rs = (ranges || []).map(function (r) { return [r[0], r[1]]; });
    if (total) {
      rs = rs.map(function (r) { return [Math.max(1, r[0]), Math.min(total, r[1])]; })
             .filter(function (r) { return r[0] <= r[1]; });
    }
    rs.sort(function (a, b) { return a[0] - b[0]; });
    var merged = [];
    for (var i = 0; i < rs.length; i++) {
      var last = merged[merged.length - 1];
      if (last && rs[i][0] <= last[1] + 1) last[1] = Math.max(last[1], rs[i][1]);
      else merged.push([rs[i][0], rs[i][1]]);
    }
    return merged;
  };

  PT.rangeToArray = function (a, b) { var p = []; for (var i = a; i <= b; i++) p.push(i); return p; };
  PT.rangesToPages = function (ranges) {
    var p = [];
    for (var i = 0; i < ranges.length; i++) p = p.concat(PT.rangeToArray(ranges[i][0], ranges[i][1]));
    return p;
  };
  // 按原顺序写回页码范围；连续的倒序也压成 7-5，和 qpdf 的写法一致
  PT.pagesToRanges = function (pages) {
    if (!pages || !pages.length) return '';
    var chunks = [], i = 0;
    while (i < pages.length) {
      var j = i;
      if (i + 1 < pages.length && Math.abs(pages[i + 1] - pages[i]) === 1) {
        var dir = pages[i + 1] - pages[i];
        j = i + 1;
        while (j + 1 < pages.length && pages[j + 1] - pages[j] === dir) j++;
        chunks.push(pages[i] + '-' + pages[j]);
        i = j + 1;
      } else {
        chunks.push(String(pages[i]));
        i++;
      }
    }
    return chunks.join(',');
  };

  /* ---------- 拆分计划：把「拆分方式」统一换算成 [{pages:[1基页码], label, title}] ---------- */

  PT.modeNames = {
    every_one: '每页一个文件',
    fixed: '每隔几页一个文件',
    ranges: '按页码范围拆',
    odd_even: '奇数页、偶数页各一个文件',
    at_pages: '在指定页前断开',
    all: '整个文件',
    bookmark: '按目录 / 书签拆',
    size: '按文件大小拆',
    keyword: '把含关键词的页单独拆出',
    blank: '按空白页分段'
  };

  PT.buildChunks = function (mode, opts, total) {
    opts = opts || {};
    var chunks = [];
    var i;
    if (!total || total < 1) return chunks;
    switch (mode) {
      case 'every_one':
        for (i = 1; i <= total; i++) chunks.push({ pages: [i] });
        break;
      case 'fixed': {
        var n = Math.max(1, parseInt(opts.n, 10) || 1);
        for (i = 1; i <= total; i += n) {
          var end = Math.min(total, i + n - 1);
          chunks.push({ pages: PT.rangeToArray(i, end) });
        }
        break;
      }
      case 'ranges': {
        var groups = null;
        if (opts.rangesText != null) groups = PT.parseRangeGroups(opts.rangesText, total);
        else if (opts.rangeGroups) groups = opts.rangeGroups;
        else if (opts.ranges) groups = opts.ranges.map(function (r) { return PT.rangeToArray(r[0], r[1]); });
        groups = groups || [];
        for (i = 0; i < groups.length; i++) {
          var ps = groups[i].filter(function (p) { return p >= 1 && p <= total; });
          if (ps.length) chunks.push({ pages: ps });
        }
        break;
      }
      case 'odd_even': {
        var odd = [], even = [];
        for (i = 1; i <= total; i++) (i % 2 ? odd : even).push(i);
        if (odd.length) chunks.push({ pages: odd, label: '奇数页' });
        if (even.length) chunks.push({ pages: even, label: '偶数页' });
        break;
      }
      case 'at_pages': {
        var cuts = (opts.splitAt || []).slice().sort(function (a, b) { return a - b; });
        var prev = 1;
        for (i = 0; i < cuts.length; i++) {
          var c = cuts[i];
          if (c <= prev || c > total) continue;
          chunks.push({ pages: PT.rangeToArray(prev, c - 1) });
          prev = c;
        }
        chunks.push({ pages: PT.rangeToArray(prev, total) });
        break;
      }
      case 'all':
        chunks.push({ pages: PT.rangeToArray(1, total) });
        break;
      default:
        throw new Error('未知拆分方式：' + mode);
    }
    return chunks.filter(function (c) { return c.pages.length > 0; });
  };

  /* ---------- 文件名 ---------- */

  PT.sanitize = function (name, maxLen) {
    var s = String(name == null ? '' : name).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
      .replace(/\s+/g, ' ').trim().replace(/^\.+/, '');
    var lim = maxLen || 80;
    if (s.length > lim) s = s.slice(0, lim);
    return s || 'output';
  };

  // 占位符：{name} 原名 {i} 序号 {nn} 补零序号 {start} {end} {count} {total} {title} {pages} {label}
  PT.renderName = function (template, ctx) {
    var pad = ctx.pad == null ? 2 : ctx.pad;
    var seq = String(ctx.i);
    while (seq.length < pad) seq = '0' + seq;
    var rangeText = ctx.pages && ctx.pages.length
      ? PT.pagesToRanges(ctx.pages)
      : (ctx.start != null ? ctx.start + '-' + ctx.end : '');
    var map = {
      name: ctx.name || 'output',
      i: seq,
      n: String(ctx.i),
      start: ctx.start != null ? String(ctx.start) : (ctx.pages ? ctx.pages[0] : ''),
      end: ctx.end != null ? String(ctx.end) : (ctx.pages ? ctx.pages[ctx.pages.length - 1] : ''),
      count: String(ctx.pages ? ctx.pages.length : 0),
      total: String(ctx.total || 0),
      title: ctx.title || ctx.label || '',
      label: ctx.label || '',
      pages: rangeText
    };
    var out = String(template || '{name}_{i}').replace(/\{(\w+)\}/g, function (_, k) {
      return map[k] != null ? map[k] : '';
    });
    // Windows 下文件名里不能出现这些字符，范围串里的逗号也去掉
    return PT.sanitize(out, 120);
  };

  PT.stripExt = function (name) {
    var s = String(name || '');
    var m = /^(.*?)(\.[A-Za-z0-9]{1,6})$/.exec(s);
    return m ? m[1] : s;
  };

  /* ---------- 输出保存（浏览器 / Electron） ---------- */

  PT.io = {
    useDir: null,           // null: 自动；false: 下载；true: 写入目录
    dirHandle: null,        // File System Access API 目录句柄（Chrome / Electron）
    nativeWriter: null,     // Electron 下由 preload 注入：async (relPath, Uint8Array) => void
    baseDir: '',            // nativeWriter 可用时的根目录
    get supported() {
      return !!(this.nativeWriter || (typeof global.showDirectoryPicker === 'function'));
    }
  };

  PT.pickDirectory = async function () {
    if (global.PTNative && global.PTNative.pickDirectory) {
      var d = await global.PTNative.pickDirectory();
      if (d) PT.io.baseDir = d;
      return d;
    }
    if (!global.showDirectoryPicker) throw new Error('当前浏览器不支持直接写文件夹，请改用「打包下载 ZIP」');
    PT.io.dirHandle = await global.showDirectoryPicker({ id: 'pt-out', mode: 'readwrite' });
    return PT.io.dirHandle.name;
  };

  PT.saveOne = async function (name, data) {
    if (PT.io.nativeWriter) return PT.io.nativeWriter(name, data);
    if (PT.io.dirHandle) {
      var parts = String(name).split('/');
      if (parts.some(function (part) {
        return !part || part === '.' || part === '..' || part.indexOf('\\') !== -1;
      })) throw new Error('无效的相对输出路径');
      var dir = PT.io.dirHandle;
      for (var i = 0; i < parts.length - 1; i++) {
        dir = await dir.getDirectoryHandle(parts[i], { create: true });
      }
      var fh = await dir.getFileHandle(parts[parts.length - 1], { create: true });
      var w = await fh.createWritable();
      await w.write(data);
      await w.close();
      return;
    }
    throw new Error('没有可用的输出目录');
  };

  PT.downloadBlob = function (blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 2000);
  };

  // 统一出口：>=2 个文件且未选目录 → 打包 ZIP；单文件 → 直接下载
  PT.emitOutputs = async function (outputs, zipName, onProgress) {
    var toFiles = outputs.filter(function (o) { return o && o.data && o.data.length; });
    if (!toFiles.length) return { kind: 'none', count: 0 };
    var hasDir = !!(PT.io.nativeWriter || PT.io.dirHandle);
    if (PT.io.useDir === true && !hasDir) throw new Error('没有可用的输出目录');
    if (PT.io.useDir !== false && hasDir) {
      var sub = PT.sanitize(zipName.replace(/\.zip$/i, ''), 60);
      for (var i = 0; i < toFiles.length; i++) {
        await PT.saveOne(sub + '/' + toFiles[i].name, toFiles[i].data);
        if (onProgress) onProgress(i + 1, toFiles.length);
      }
      return { kind: 'dir', count: toFiles.length, dir: PT.io.baseDir || (PT.io.dirHandle && PT.io.dirHandle.name) };
    }
    if (toFiles.length === 1) {
      PT.downloadBlob(new Blob([toFiles[0].data], { type: 'application/octet-stream' }), toFiles[0].name);
      return { kind: 'single', count: 1 };
    }
    if (!global.JSZip) throw new Error('JSZip 未加载，无法打包');
    var zip = new global.JSZip();
    for (var j = 0; j < toFiles.length; j++) {
      zip.file(toFiles[j].name, toFiles[j].data);
      if (onProgress && j % 5 === 0) onProgress(j + 1, toFiles.length);
    }
    var blob = await zip.generateAsync({ type: 'blob', compression: 'STORE', mimeType: 'application/zip' },
      function (m) { if (onProgress) onProgress(Math.round(m.percent), 100); });
    PT.downloadBlob(blob, PT.sanitize(zipName, 80) + '.zip');
    return { kind: 'zip', count: toFiles.length };
  };

  /* ---------- 拆分产物清单（manifest） ---------- */
  /* 一次拆分除了产物文件，还交一份机器可读的清单：
     { source, splitMode, totalPages, outputs:[{ file, pageRange, pageCount, bookmark? / section? }] }
     页面顺序按产物里的原顺序写（7-3 就写 7-3），不重排；页数以产物回读口径为准。 */

  PT.splitModeLabel = {
    every_one: '每页一个文件', fixed: '每隔几页一个文件', ranges: '按页码范围拆',
    odd_even: '奇数页 / 偶数页', at_pages: '在指定页前断开', bookmark: '按目录 / 书签拆',
    keyword: '按关键词拆', size: '按文件大小拆', selected: '只拆勾选的页', all: '整个文件',
    heading: '按标题拆', section: '按章节 / 分节拆', exact_page: '按 Word 真实分页拆',
    rendered_page: '按估算页拆', manual_break: '按分页符拆',
    every_n_blocks: '每隔几段一个文件', every_block: '每段一个文件'
  };

  PT.buildManifest = function (spec) {
    spec = spec || {};
    var outs = spec.outputs || [], items = [];
    for (var i = 0; i < outs.length; i++) {
      var o = outs[i];
      if (!o || o.extra) continue;
      var item = {
        file: o.name || o.file || '',
        pageRange: PT.pagesToRanges((o.pages && o.pages.length) ? o.pages
          : (o.start != null && o.end != null ? PT.rangeToArray(o.start, o.end) : [])),
        pageCount: (o.pages && o.pages.length) ? o.pages.length
          : (o.start != null && o.end != null ? (o.end - o.start + 1) : 0)
      };
      var title = o.title || o.label || '';
      if (title && title !== '前置页') {
        if (spec.splitMode === 'bookmark') item.bookmark = title;
        else if (spec.kind && spec.kind !== 'pdf') item.section = title;
      }
      items.push(item);
    }
    return {
      source: spec.source || '',
      splitMode: spec.splitMode || '',
      totalPages: spec.totalPages == null ? 0 : spec.totalPages,
      outputs: items
    };
  };

  PT.manifestJson = function (m) {
    return JSON.stringify(m, null, 2) + '\n';
  };

  /* 批量拆分（一次处理多个来源）时合成一份：每个 output 多带 source，顶层 totalPages 是各来源之和。 */
  PT.mergeManifests = function (list) {
    list = (list || []).filter(Boolean);
    if (!list.length) return null;
    if (list.length === 1) return list[0];
    var outputs = [], total = 0;
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      total += m.totalPages || 0;
      for (var j = 0; j < (m.outputs || []).length; j++) {
        var o = {}, src = m.outputs[j];
        for (var k in src) if (Object.prototype.hasOwnProperty.call(src, k)) o[k] = src[k];
        o.source = m.source;
        outputs.push(o);
      }
    }
    return {
      source: list.map(function (m) { return m.source; }).join('、'),
      splitMode: list[0].splitMode || '',
      totalPages: total,
      outputs: outputs
    };
  };

  /* ---------- 停止长任务 ---------- */

  PT.cancel = { flag: false };
  PT.checkCancel = function () {
    if (PT.cancel.flag) {
      var e = new Error('已停止');
      e.cancelled = true;
      throw e;
    }
  };

  /* ---------- 杂项 ---------- */

  PT.fmtSize = function (n) {
    if (n == null) return '-';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(2) + ' MB';
  };

  PT.shortTitle = function (text, len) {
    var s = String(text || '').replace(/\s+/g, ' ').trim();
    var lim = len || 24;
    return s.length > lim ? s.slice(0, lim) + '…' : s;
  };

  PT.escapeHtml = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = PT;
})(typeof window !== 'undefined' ? window : globalThis);
