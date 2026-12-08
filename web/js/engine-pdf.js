/* PDF 引擎：pdf-lib 负责拆/合/改页面，pdf.js 负责预览·书签·取词 */
(function (global) {
  'use strict';
  var PT = (global.PT = global.PT || {});
  var pdfjsLib = null;

  PT.initPdfjs = function (lib) { pdfjsLib = lib || global.pdfjsLib || null; };

  function lib() {
    var L = global.PDFLib || (typeof require === 'function' ? null : null);
    if (!L) throw new Error('pdf-lib 未加载');
    return L;
  }

  // 兼容 ArrayBuffer / TypedArray / Buffer（注意 Buffer 可能是共享内存池的切片）
  function bytesToU8(buf) {
    if (!buf) return new Uint8Array(0);
    if (buf instanceof Uint8Array) return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    if (typeof ArrayBuffer !== 'undefined' && buf instanceof ArrayBuffer) return new Uint8Array(buf);
    if (buf.buffer instanceof ArrayBuffer) return new Uint8Array(buf.buffer, buf.byteOffset || 0, buf.byteLength);
    return new Uint8Array(buf);
  }
  PT.bytesToU8 = bytesToU8;

  /* 取某一页真正生效的 /Resources。
     注意 pdf-lib 页面节点上的 `.dict` 不是 PDFDict（没有 lookup、也不替你解引用），
     必须用带类型的访问器 node.Resources()；另外 /Resources 常写在页面树上级，要沿 Parent() 往上找。 */
  function resourcesOf(L, ctx, node) {
    var cur = node, guard = 0;
    while (cur && guard++ < 10) {
      try {
        var r = null;
        if (typeof cur.Resources === 'function') r = cur.Resources();
        else if (typeof cur.lookup === 'function') r = cur.lookup(L.PDFName.of('Resources'));
        if (r instanceof L.PDFRef) r = ctx.lookup(r);
        if (r && typeof r.lookup === 'function') return r;
      } catch (e) { /* 这一层读歪了就往上试 */ }
      if (typeof cur.Parent !== 'function') break;
      try {
        var up = cur.Parent();
        cur = (up instanceof L.PDFRef) ? ctx.lookup(up) : up;
      } catch (e) { break; }
    }
    return null;
  }

  /* ---------- 书签 / 目录：读旧树 → 按输出页序重建 ---------- */
  /* pdf-lib 只能复制页面，不会带大纲。这里直接读写 PDF 低层对象：
     /Outlines → /First/Next 兄弟链 → /Title + /Dest（数组或命名目标）+ /A 动作 */
  function refTag(v) { return v && v.toString ? v.toString() : String(v); }

  /* 数文件里 startxref 出现几次：多于 1 次说明有增量更新历史，旧版本的内容还躺在字节里 */
  function countStartXref(u8) {
    var pat = 'startxref', n = 0, i = 0, k;
    while (i + pat.length <= u8.length) {
      for (k = 0; k < pat.length; k++) if (u8[i + k] !== pat.charCodeAt(k)) break;
      if (k === pat.length) { n++; i += pat.length; } else i++;
    }
    return n;
  }

  /* 把一个 PDF 对象里出现的所有间接引用记进 acc（流对象只看字典，不看内容字节） */
  function markRefs(L, v, acc, depth) {
    if (!v || depth > 10) return;
    if (v instanceof L.PDFRef) { acc[refTag(v)] = true; return; }
    var dict = null, arr = null;
    if (v instanceof L.PDFArray) arr = v;
    else if (v instanceof L.PDFDict) dict = v;
    else if (v.dict instanceof L.PDFDict) dict = v.dict;
    if (dict && dict.keys) {
      var ks = dict.keys();
      for (var i = 0; i < ks.length; i++) markRefs(L, dict.get(ks[i]), acc, depth + 1);
    }
    if (arr && arr.size) {
      for (var j = 0; j < arr.size(); j++) markRefs(L, arr.get(j), acc, depth + 1);
    }
  }

  function copyMeta(L, srcDoc, out) {
    try {
      var t = srcDoc.getTitle(), a = srcDoc.getAuthor(), s = srcDoc.getSubject(), k = srcDoc.getKeywords();
      if (t) out.setTitle(t);
      if (a) out.setAuthor(a);
      if (s) out.setSubject(s);
      if (k) out.setKeywords(k);
      out.setProducer('分页拆分工具');
      out.setCreator(srcDoc.getCreator() || '分页拆分工具');
    } catch (e) { /* 元数据读取失败不影响正文 */ }
  }

  function collectNamedDests(ctx, doc, L) {
    var out = {};
    function fromTree(dict) {
      if (!dict || !dict.get) return;
      var names = dict.get(L.PDFName.of('Names'));
      if (names) {
        var arr = ctx.lookup(names);
        if (arr && typeof arr.size === 'function') {
          for (var i = 0; i + 1 < arr.size(); i += 2) {
            var k = ctx.lookup(arr.get(i));
            out[k && k.decodeText ? k.decodeText() : refTag(k)] = arr.get(i + 1);
          }
        }
      }
      var kids = dict.get(L.PDFName.of('Kids'));
      if (kids) {
        var ka = ctx.lookup(kids);
        if (ka && typeof ka.size === 'function') {
          for (var j = 0; j < ka.size(); j++) fromTree(ctx.lookup(ka.get(j)));
        }
      }
    }
    try {
      var d = ctx.lookup(doc.catalog.get(L.PDFName.of('Dests')));
      if (d && d.entries) d.entries().forEach(function (e) { out[e[0].decodeText ? e[0].decodeText() : refTag(e[0])] = e[1]; });
    } catch (e) { /* 老式 /Dests 字典不存在是常态 */ }
    try {
      var n = ctx.lookup(doc.catalog.get(L.PDFName.of('Names')));
      if (n && n.get) fromTree(ctx.lookup(n.get(L.PDFName.of('Dests'))));
    } catch (e) {}
    return out;
  }

  /* ---------- 文档级结构：注释 / 内部链接 / 表单 / 页码标签 ----------
     对照 PDFBox Splitter 的 processAnnotations/fixDestinations 与 qpdf 的 fixCopiedAnnotations：
     复制页面前先把 /P、/Dest、/GoTo 这些「指向某页」的引用摘下来，复制完再按新旧页映射接回去。
     不摘的话 pdf-lib 会顺着 /Dest 把链接目标页整页拷进产物——看不见，但内容确实在文件里。 */

  function makeDestLookup(L, doc) {
    var ctx = doc.context;
    var refIdx = {}, pages = doc.getPages();
    for (var i = 0; i < pages.length; i++) if (pages[i].ref) refIdx[refTag(pages[i].ref)] = i;
    var named = collectNamedDests(ctx, doc, L);
    function resolve(v, depth) {
      if (v == null || depth > 4) return null;
      try {
        var d = ctx.lookup(v);
        if (d instanceof L.PDFName || d instanceof L.PDFString || d instanceof L.PDFHexString) {
          var key = d.decodeText ? d.decodeText() : refTag(d);
          return named[key] == null ? null : resolve(named[key], depth + 1);
        }
        if (d instanceof L.PDFArray) {
          if (!d.size()) return null;
          var raw0 = d.get(0), idx = -1;
          if (typeof raw0 === 'number') idx = raw0;
          else if (refIdx[refTag(raw0)] != null) idx = refIdx[refTag(raw0)];
          else {
            var r0 = ctx.lookup(raw0);
            if (typeof r0 === 'number') idx = r0;
            else if (r0 && r0.ref && refIdx[refTag(r0.ref)] != null) idx = refIdx[refTag(r0.ref)];
          }
          if (idx < 0) return null;
          var tail = [];
          for (var k = 1; k < d.size(); k++) tail.push(d.get(k));
          return { index: idx, tail: tail };
        }
        if (typeof d === 'number') return { index: d, tail: [] };
      } catch (e) {}
      return null;
    }
    return resolve;
  }

  // 源文档的页码标签：/PageLabels → /Nums 扁平表（或 /Kids 树）
  function readLabelEntries(L, doc) {
    var ctx = doc.context, out = [];
    function num(v) {
      var d = ctx.lookup(v);
      if (d == null) return null;
      if (typeof d === 'number') return d;
      try { return d.asNumber ? d.asNumber() : null; } catch (e) { return null; }
    }
    function walk(node, depth) {
      if (!node || !node.get || depth > 8) return;
      var nums = ctx.lookup(node.get(L.PDFName.of('Nums')));
      if (nums && nums.size) {
        for (var i = 0; i + 1 < nums.size(); i += 2) {
          var k = num(nums.get(i)), v = ctx.lookup(nums.get(i + 1));
          if (k != null && v && v.get) out.push({ index: k, dict: v });
        }
      }
      var kids = ctx.lookup(node.get(L.PDFName.of('Kids')));
      if (kids && kids.size) for (var j = 0; j < kids.size(); j++) walk(ctx.lookup(kids.get(j)), depth + 1);
    }
    walk(ctx.lookup(doc.catalog.get(L.PDFName.of('PageLabels'))), 0);
    out.sort(function (a, b) { return a.index - b.index; });
    return out;
  }

  function romanNum(n) {
    if (n < 1 || n > 3999) return String(n);
    var map = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'],
      [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
    var s = '';
    for (var i = 0; i < map.length; i++) while (n >= map[i][0]) { s += map[i][1]; n -= map[i][0]; }
    return s;
  }

  function alphaNum(n) {
    if (n < 1) return String(n);
    var s = '';
    while (n > 0) { var r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
    return s;
  }

  function fmtLabel(style, n) {
    if (style === 'R') return romanNum(n);
    if (style === 'r') return romanNum(n).toLowerCase();
    if (style === 'A') return alphaNum(n);
    if (style === 'a') return alphaNum(n).toLowerCase();
    return String(n);
  }

  // 源页 i 的标签；没写标签时返回 null（阅读器按页序默认数字）
  function labelAt(entries, i) {
    var L = lib();
    var e = null;
    for (var k = 0; k < entries.length; k++) {
      if (entries[k].index <= i) e = entries[k]; else break;
    }
    if (!e) return null;
    var d = e.dict, ctx = d.context;
    function nameOf(key) {
      var v = ctx.lookup(d.get(L.PDFName.of(key)));
      if (!v) return '';
      return v.decodeText ? v.decodeText() : String(v).replace(/^\//, '');
    }
    function strOf(key) {
      var v = ctx.lookup(d.get(L.PDFName.of(key)));
      return v && v.decodeText ? v.decodeText() : '';
    }
    var style = nameOf('S');
    var prefix = strOf('P');
    var start = 1;
    try {
      var st = ctx.lookup(d.get(L.PDFName.of('St')));
      if (st && st.asNumber) start = st.asNumber();
    } catch (e2) {}
    var number = start + (i - e.index);
    return { style: style, prefix: prefix, number: number, text: prefix + (style ? fmtLabel(style, number) : '') };
  }

  // labels[i] = {style,prefix,number,text} | null（按输出页顺序）
  // 压缩成尽量少的 /Nums 条目：同一段前缀 + 连续编号只写一条
  function writePageLabels(out, labels) {
    var L = lib();
    var nums = [], cur = null, n = 0;
    for (var k = 0; k < labels.length; k++) {
      var lab = labels[k];
      if (!lab) continue;
      var expected = cur ? (cur.style ? cur.prefix + fmtLabel(cur.style, cur.number + (k - cur.at)) : cur.prefix) : null;
      if (cur && expected === lab.text) continue;
      var d = {};
      if (lab.style) { d.S = lab.style; d.St = Math.max(1, lab.number); }
      if (lab.prefix) d.P = L.PDFHexString.fromText(lab.prefix);
      nums.push(k, out.context.obj(d));
      cur = { style: lab.style, prefix: lab.prefix, number: lab.number, at: k };
      n++;
    }
    if (!nums.length) return 0;
    out.catalog.set(L.PDFName.of('PageLabels'), out.context.obj({ Nums: nums }));
    return n;
  }

  function labelSeries(srcDoc, L, indices) {
    var entries = readLabelEntries(L, srcDoc);
    if (!entries.length) return null;
    var out = [];
    for (var i = 0; i < indices.length; i++) {
      out.push(indices[i] == null ? null : labelAt(entries, indices[i]));
    }
    return out;
  }

  /* 表单域：把一个 widget 的祖先链（/T /FT /V /Ff /DA ...）收集成扁平一份。
     拆分后字段树只保留本份的 widget，所以用「完全限定名 + 去重后缀」重新挂在 /Fields 下。 */
  function collectFieldMeta(L, ctx, widget) {
    var names = [], meta = {}, cur = widget, guard = 0;
    function take(key, slot) {
      if (meta[slot] != null) return;
      var v = cur.get(L.PDFName.of(key));
      if (v != null) meta[slot] = v;
    }
    while (cur && cur.get && guard++ < 24) {
      var t = cur.get(L.PDFName.of('T'));
      if (t != null) {
        var tv = ctx.lookup(t);
        names.unshift(tv && tv.decodeText ? tv.decodeText() : String(tv || ''));
      }
      take('FT', 'ft'); take('V', 'v'); take('DV', 'dv'); take('Ff', 'ff');
      take('DA', 'da'); take('Q', 'q'); take('Opt', 'opt'); take('MaxLen', 'maxLen');
      var p = cur.get(L.PDFName.of('Parent'));
      cur = p ? ctx.lookup(p) : null;
    }
    meta.name = names.join('.').replace(/^\s+|\s+$/g, '');
    if (meta.ft && String(meta.ft) === '/Sig') meta.sig = true;
    return meta;
  }

  /* 摘掉一页上所有「指向别页」的引用，返回可复原的凭据。
     同时摘掉 /B（文章线索），避免顺着线索把别页拖进来。 */
  function stripPageLinks(L, doc, idx) {
    var ctx = doc.context;
    var page = doc.getPage(idx);
    var arr = page.node.Annots ? page.node.Annots() : null;
    var stash = { page: page, arr: arr || null, items: [], bead: null, beadHad: false };
    if (!arr || !arr.size) return stash;
    var onPage = {};
    for (var z = 0; z < arr.size(); z++) {
      var raw = arr.get(z);
      if (raw instanceof L.PDFRef) onPage[refTag(raw)] = true;
    }
    for (var i = 0; i < arr.size(); i++) {
      var ref = arr.get(i), d = ctx.lookup(ref);
      if (!d || !d.get) { stash.items.push(null); continue; }
      var info = { ref: ref, subtype: '', hadP: false, p: null, dest: null, action: null,
                   meta: null, parent: null, popup: null, popupP: null, popupDest: null, irt: null };
      if (d.has(L.PDFName.of('P'))) { info.hadP = true; info.p = d.get(L.PDFName.of('P')); d.delete(L.PDFName.of('P')); }
      if (d.has(L.PDFName.of('Dest'))) { info.dest = d.get(L.PDFName.of('Dest')); d.delete(L.PDFName.of('Dest')); }
      var a = d.get(L.PDFName.of('A'));
      if (a != null) {
        var ad = ctx.lookup(a);
        var s = ad && ad.get ? ctx.lookup(ad.get(L.PDFName.of('S'))) : null;
        if (s && String(s) === '/GoTo') { info.action = a; d.delete(L.PDFName.of('A')); }
      }
      var sub = ctx.lookup(d.get(L.PDFName.of('Subtype')));
      info.subtype = sub ? String(sub) : '';
      if (info.subtype === '/Widget') {
        info.meta = collectFieldMeta(L, ctx, d);
        if (d.has(L.PDFName.of('Parent'))) { info.parent = d.get(L.PDFName.of('Parent')); d.delete(L.PDFName.of('Parent')); }
      }
      if (d.has(L.PDFName.of('Popup'))) {
        var popRef = d.get(L.PDFName.of('Popup')), pop = ctx.lookup(popRef);
        if (pop && pop.get) {
          info.popup = pop;
          if (pop.has(L.PDFName.of('P'))) { info.popupP = pop.get(L.PDFName.of('P')); pop.delete(L.PDFName.of('P')); }
          if (pop.has(L.PDFName.of('Dest'))) { info.popupDest = pop.get(L.PDFName.of('Dest')); pop.delete(L.PDFName.of('Dest')); }
        }
      }
      if (d.has(L.PDFName.of('IRT'))) {
        var irt = d.get(L.PDFName.of('IRT'));
        if (!onPage[refTag(irt)]) { info.irt = irt; d.delete(L.PDFName.of('IRT')); }
      }
      stash.items.push(info);
    }
    if (page.node.has(L.PDFName.of('B'))) {
      stash.beadHad = true; stash.bead = page.node.get(L.PDFName.of('B')); page.node.delete(L.PDFName.of('B'));
    }
    return stash;
  }

  function restorePageLinks(L, doc, stash) {
    var ctx = doc.context;
    for (var i = 0; i < stash.items.length; i++) {
      var info = stash.items[i];
      if (!info) continue;
      var d = ctx.lookup(info.ref);
      if (!d || !d.get) continue;
      if (info.hadP) d.set(L.PDFName.of('P'), info.p);
      if (info.dest != null) d.set(L.PDFName.of('Dest'), info.dest);
      if (info.action != null) d.set(L.PDFName.of('A'), info.action);
      if (info.parent != null) d.set(L.PDFName.of('Parent'), info.parent);
      if (info.irt != null) d.set(L.PDFName.of('IRT'), info.irt);
      if (info.popup) {
        if (info.popupP != null) info.popup.set(L.PDFName.of('P'), info.popupP);
        if (info.popupDest != null) info.popup.set(L.PDFName.of('Dest'), info.popupDest);
      }
    }
    if (stash.beadHad) stash.page.node.set(L.PDFName.of('B'), stash.bead);
  }

  /* 把复制过来的注释接回新页：改 /P、把内部链接指到新页、把清单外的链接改为「点不动」、
     widget 变成新文档的顶层字段。srcToOut: 源页索引 → 输出 PDFPage（首次出现）。 */
  function fixCopiedPage(L, out, src, outPage, stash, srcToOut, resolveDest, stats, fieldCtx) {
    if (!stash || !stash.arr) return;
    var ctx = out.context;
    var arr = outPage.node.Annots ? outPage.node.Annots() : null;
    if (!arr) return;
    for (var i = 0; i < arr.size(); i++) {
      var info = stash.items[i];
      var cd = ctx.lookup(arr.get(i));
      if (!cd || !cd.get) continue;
      cd.set(L.PDFName.of('P'), outPage.ref);
      if (info && info.subtype === '/Link') {
        var srcDest = info.dest;
        if (srcDest == null && info.action != null) {
          var ad = src.context.lookup(info.action);
          srcDest = ad && ad.get ? ad.get(L.PDFName.of('D')) : null;
        }
        if (srcDest != null) {
          var r = resolveDest(srcDest);
          var tgt = r ? srcToOut[r.index] : null;
          if (tgt) {
            var destArr = [tgt.ref];
            for (var t = 0; t < r.tail.length; t++) destArr.push(r.tail[t]);
            cd.set(L.PDFName.of('Dest'), ctx.obj(destArr));
            stats.links++;
          } else {
            stats.linksOut++;
          }
        }
      }
      if (info && info.subtype === '/Widget') {
        var meta = info.meta || {};
        /* 同一父字段下的多个 widget（单选组、多选组）必须共用一个字段对象，
           否则每个按钮都会变成独立字段、/V 语义就错了。 */
        var key = info.parent ? (fieldCtx.docScope || '') + '|p:' + refTag(info.parent) : 'w:' + refTag(arr.get(i));
        var grp = fieldCtx.groups[key];
        if (!grp) {
          var nm = meta.name || ('field' + (fieldCtx.fields.length + 1));
          var base = nm, sfx = 0;
          while (fieldCtx.names[nm]) { sfx++; nm = base + '+' + sfx; }
          fieldCtx.names[nm] = true;
          var fdict = out.context.obj({});
          fdict.set(L.PDFName.of('T'), L.PDFHexString.fromText(nm));
          var kids = out.context.obj([]);
          fdict.set(L.PDFName.of('Kids'), kids);
          var pass = { ft: 'FT', v: 'V', dv: 'DV', ff: 'Ff', da: 'DA', q: 'Q', opt: 'Opt', maxLen: 'MaxLen' };
          var copier = null;
          Object.keys(pass).forEach(function (k) {
            if (meta[k] == null) return;
            if (k === 'v' && meta.sig) return;   // 签名值搬过去只会变成无效签名，直接不写
            var v = meta[k];
            if (v && v.constructor && v.constructor.name === 'PDFRef') {
              copier = copier || L.PDFObjectCopier.for(src.context, out.context);
              v = copier.copy(v);
            }
            fdict.set(L.PDFName.of(pass[k]), v);
          });
          grp = { ref: out.context.register(fdict), kids: kids };
          fieldCtx.groups[key] = grp;
          fieldCtx.fields.push(grp.ref);
          if (meta.sig) stats.sig = (stats.sig || 0) + 1;
        }
        // 字段属性已移到新字段对象上，widget 自己只留外观，避免同名字段被拼成 a.b
        ['T', 'FT', 'V', 'DV', 'Ff', 'DA', 'Q', 'Opt', 'MaxLen'].forEach(function (k) {
          cd.delete(L.PDFName.of(k));
        });
        if (arr.get(i) instanceof L.PDFRef) {
          grp.kids.push(arr.get(i));
          cd.set(L.PDFName.of('Parent'), grp.ref);
        }
        stats.fields++;
      }
      if (info && info.popup) {
        var popRef = cd.get(L.PDFName.of('Popup'));
        var pop = popRef ? ctx.lookup(popRef) : null;
        if (pop && pop.get) pop.set(L.PDFName.of('P'), outPage.ref);
      }
      stats.annots++;
    }
  }

  function attachAcroForm(L, out, src, fields, stats) {
    if (!fields.length) return;
    var acro = src && src.catalog ? src.catalog.get(L.PDFName.of('AcroForm')) : null;
    acro = acro ? src.context.lookup(acro) : null;
    if (acro && acro.get && acro.get(L.PDFName.of('XFA')) != null) stats.xfa = true;
    var d = out.context.obj({ Fields: out.context.obj(fields) });
    if (acro && acro.get) {
      try {
        var dr = acro.get(L.PDFName.of('DR'));
        if (dr != null) d.set(L.PDFName.of('DR'), L.PDFObjectCopier.for(src.context, out.context).copy(dr));
      } catch (e) {}
      ['DA', 'Q'].forEach(function (k) {
        var v = acro.get(L.PDFName.of(k));
        if (v != null) d.set(L.PDFName.of(k), v);
      });
      var ne = acro.get(L.PDFName.of('NeedAppearances'));
      d.set(L.PDFName.of('NeedAppearances'), ne != null ? ne : out.context.obj(true));
    } else {
      d.set(L.PDFName.of('NeedAppearances'), out.context.obj(true));
    }
    out.catalog.set(L.PDFName.of('AcroForm'), d);
  }

  // 读出整棵书签树：{title, page(0 基源页索引|-1), url, children[]}
  function readOutline(L, doc) {
    var ctx = doc.context;
    var refIdx = {}, pages = doc.getPages();
    for (var i = 0; i < pages.length; i++) if (pages[i].ref) refIdx[refTag(pages[i].ref)] = i;
    var named = collectNamedDests(ctx, doc, L);
    function destIndex(v, depth) {
      if (v == null || depth > 4) return -1;
      try {
        var d = ctx.lookup(v);
        if (d instanceof L.PDFName || d instanceof L.PDFString || d instanceof L.PDFHexString) {
          var key = d.decodeText ? d.decodeText() : refTag(d);
          return named[key] == null ? -1 : destIndex(named[key], depth + 1);
        }
        if (d instanceof L.PDFArray) {
          if (!d.size()) return -1;
          var raw0 = d.get(0);
          if (typeof raw0 === 'number') return raw0;
          if (refIdx[refTag(raw0)] != null) return refIdx[refTag(raw0)];
          var r0 = ctx.lookup(raw0);
          if (typeof r0 === 'number') return r0;
          if (r0 && r0.ref && refIdx[refTag(r0.ref)] != null) return refIdx[refTag(r0.ref)];
          return -1;
        }
        if (typeof d === 'number') return d;
      } catch (e) {}
      return -1;
    }
    function item(dict) {
      var node = { title: '', page: -1, url: '', children: [] };
      try {
        var t = ctx.lookup(dict.get(L.PDFName.of('Title')));
        node.title = t && t.decodeText ? t.decodeText() : '';
      } catch (e) {}
      try { node.page = destIndex(dict.get(L.PDFName.of('Dest')), 0); } catch (e) {}
      if (node.page < 0) {
        try {
          var a = ctx.lookup(dict.get(L.PDFName.of('A')));
          if (a && a.get) {
            var dv = a.get(L.PDFName.of('D'));
            if (dv != null) node.page = destIndex(dv, 0);
            if (node.page < 0) {
              var s = ctx.lookup(a.get(L.PDFName.of('S')));
              var sName = s && s.decodeText ? s.decodeText() : '';
              if (sName === 'URI') {
                var u = ctx.lookup(a.get(L.PDFName.of('URI')));
                node.url = (u && u.decodeText) ? u.decodeText() : '';
              }
            }
          }
        } catch (e) {}
      }
      try {
        var f = dict.get(L.PDFName.of('First')), guard = 0;
        while (f && guard++ < 4000) {
          var child = ctx.lookup(f);
          if (!child || !child.get) break;
          node.children.push(item(child));
          f = child.get(L.PDFName.of('Next'));
        }
      } catch (e) {}
      return node;
    }
    var out = [], guard2 = 0;
    try {
      var root = doc.catalog.get(L.PDFName.of('Outlines'));
      root = root ? ctx.lookup(root) : null;
      if (!root || !root.get) return [];
      var f2 = root.get(L.PDFName.of('First'));
      while (f2 && guard2++ < 4000) {
        var it = ctx.lookup(f2);
        if (!it || !it.get) break;
        out.push(item(it));
        f2 = it.get(L.PDFName.of('Next'));
      }
    } catch (e) {}
    return out;
  }

  function indexMapOf(specs) {
    var m = {};
    for (var i = 0; i < specs.length; i++) {
      var sp = specs[i];
      if (sp && !sp.blank && sp.page != null && m[sp.page] == null) m[sp.page] = i;
    }
    return m;
  }

  function translateTree(nodes, map) {
    var out = [];
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      out.push({
        title: n.title,
        url: n.url,
        page: (n.page >= 0 && map[n.page] != null) ? map[n.page] : -1,
        children: translateTree(n.children || [], map)
      });
    }
    return out;
  }

  // nodes 里的 page 已是输出文档里的 0 基页索引；拆不进去的整枝会被丢掉
  function writeOutline(L, outDoc, nodes) {
    var ctx = outDoc.context;
    var refs = outDoc.getPages().map(function (p) { return p.ref || null; });
    function makeItems(list) {
      var made = [], i;
      for (i = 0; i < list.length; i++) {
        var n = list[i];
        var kids = makeItems(n.children || []);
        var pageRef = (n.page >= 0 && refs[n.page]) ? refs[n.page] : null;
        if (!pageRef && !kids.length && !n.url) continue;
        var d = L.PDFDict.withContext(ctx);
        d.set(L.PDFName.of('Title'), L.PDFHexString.fromText(n.title || ''));
        /* 带 xyz 的节点落到「页上某一点」（拼版书签用它指到这一页缩放后的左上角）；
           其余仍是整页 /Fit，拆并整理那些出口的语义一个字节都不变 */
        if (pageRef && n.xyz && n.xyz.length === 2) {
          d.set(L.PDFName.of('Dest'), ctx.obj([pageRef, L.PDFName.of('XYZ'),
            ctx.obj(n.xyz[0]), ctx.obj(n.xyz[1]), null]));
        } else if (pageRef) d.set(L.PDFName.of('Dest'), ctx.obj([pageRef, L.PDFName.of('Fit')]));
        else if (n.url) d.set(L.PDFName.of('A'), ctx.obj({ S: 'URI', URI: L.PDFString.of(n.url) }));
        var sum = 0;
        kids.forEach(function (k) { sum += k.count; });
        if (kids.length) {
          d.set(L.PDFName.of('First'), kids[0].ref);
          d.set(L.PDFName.of('Last'), kids[kids.length - 1].ref);
          d.set(L.PDFName.of('Count'), ctx.obj(sum));
        }
        var ref = ctx.register(d);
        kids.forEach(function (k) { k.dict.set(L.PDFName.of('Parent'), ref); });
        made.push({ dict: d, ref: ref, count: 1 + sum });
      }
      for (var j = 0; j < made.length; j++) {
        if (j > 0) made[j].dict.set(L.PDFName.of('Prev'), made[j - 1].ref);
        if (j < made.length - 1) made[j].dict.set(L.PDFName.of('Next'), made[j + 1].ref);
      }
      return made;
    }
    var all = makeItems(nodes);
    if (!all.length) return 0;
    var rootD = L.PDFDict.withContext(ctx);
    rootD.set(L.PDFName.of('Type'), L.PDFName.of('Outlines'));
    rootD.set(L.PDFName.of('First'), all[0].ref);
    rootD.set(L.PDFName.of('Last'), all[all.length - 1].ref);
    var total = 0;
    all.forEach(function (a) { total += a.count; });
    rootD.set(L.PDFName.of('Count'), ctx.obj(total));
    outDoc.catalog.set(L.PDFName.of('Outlines'), ctx.register(rootD));
    return total;
  }

  function tryReadOutline(L, doc) {
    try { return readOutline(L, doc); } catch (e) { return []; }
  }

  // 顶层一个文件一个分组节点（合并产物用），点分组名跳到该文件第一页
  function groupTree(perFile) {
    var out = [];
    perFile.forEach(function (g) {
      if (!g.tree || !g.tree.length) return;
      out.push({ title: g.title || '', url: '', page: g.firstOut != null ? g.firstOut : -1, children: g.tree });
    });
    return out;
  }

  /* ---------- 页角盖章：来源文件 + 原页号 ---------- */

  /* 把一行小字画成透明底 PNG。中文不打包字体，直接用系统字体渲染；
     再按页面 /Rotate 逆时针预旋，贴上去在屏幕上才是正着可读的。 */
  async function stampImage(out, text, rot, size) {
    var S = 4;                       // 4 倍超采样，缩到 7pt 才不糊
    var px = Math.round(size * S);
    var font = px + 'px "Microsoft YaHei","PingFang SC","Noto Sans CJK SC",system-ui,sans-serif';
    var probe = document.createElement('canvas').getContext('2d');
    probe.font = font;
    var pad = Math.round(px * 0.3);
    var w0 = Math.ceil(probe.measureText(text).width) + pad * 2;
    var h0 = Math.round(px * 1.4);
    var cv = document.createElement('canvas');
    cv.width = w0; cv.height = h0;
    var g = cv.getContext('2d');
    g.font = font; g.textBaseline = 'middle'; g.lineJoin = 'round';
    g.lineWidth = Math.max(2, px * 0.18);
    g.strokeStyle = 'rgba(255,255,255,0.9)';   // 白描边，压在正文上也看得清
    g.fillStyle = '#3b3b3b';
    g.strokeText(text, pad, h0 / 2);
    g.fillText(text, pad, h0 / 2);
    if (rot) {
      var rc = document.createElement('canvas');
      var rg = rc.getContext('2d');
      if (rot === 90) { rc.width = h0; rc.height = w0; rg.translate(0, rc.height); rg.rotate(-Math.PI / 2); }
      else if (rot === 180) { rc.width = w0; rc.height = h0; rg.translate(w0, h0); rg.rotate(-Math.PI); }
      else { rc.width = h0; rc.height = w0; rg.translate(rc.width, 0); rg.rotate(-Math.PI * 1.5); }
      rg.drawImage(cv, 0, 0);
      cv = rc;
    }
    var bytes = await new Promise(function (r) {
      cv.toBlob(function (b) { b.arrayBuffer().then(function (a) { r(new Uint8Array(a)); }); }, 'image/png');
    });
    return { img: await out.embedPng(bytes), stripW: w0 / S, stripH: h0 / S };
  }

  /* 水印条：把一行字按角度画到一张透明底 PNG 上，透明度烘进 alpha 本身（不靠 ExtGState，
     老阅读器只看这一张图也认），返回 PNG 字节与「显示方向上占多大」（磅）。
     角度是在显示方向上量的：正值让字往右上斜。rot 是这一页的 /Rotate：PNG 先按页面转向预旋，
     贴上去在屏幕上才是正着可读的（不预旋的话，旋转页上的水印会跟着页面躺倒）。 */
  async function rasterStrip(text, angle, opacity, color, size, rot) {
    var S = 3;                                  // 3 倍超采样：水印字大，糊一点也看不出，别把体积撑爆
    var px = Math.max(6, Math.round(size * S));
    var font = px + 'px "Microsoft YaHei","PingFang SC","Noto Sans CJK SC",system-ui,sans-serif';
    var probe = document.createElement('canvas').getContext('2d');
    probe.font = font;
    var tw = Math.ceil(probe.measureText(text).width);
    var th = Math.round(px * 1.3);
    var rad = angle * Math.PI / 180, ca = Math.abs(Math.cos(rad)), sa = Math.abs(Math.sin(rad));
    var pad = Math.round(px * 0.2);
    var W = Math.ceil(tw * ca + th * sa) + pad * 2;
    var H = Math.ceil(tw * sa + th * ca) + pad * 2;
    var cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    var g = cv.getContext('2d');
    g.translate(W / 2, H / 2);
    g.rotate(-rad);
    g.font = font; g.textBaseline = 'middle'; g.textAlign = 'center';
    g.fillStyle = 'rgba(' + color[0] + ',' + color[1] + ',' + color[2] + ',' + opacity + ')';
    g.fillText(text, 0, 0);
    if (rot) {                                  // 预旋：尺寸按转向交换，返回的 w/h 仍是「显示方向上」那一块
      var rc = document.createElement('canvas');
      var rg = rc.getContext('2d');
      if (rot === 90) { rc.width = H; rc.height = W; rg.translate(0, rc.height); rg.rotate(-Math.PI / 2); }
      else if (rot === 180) { rc.width = W; rc.height = H; rg.translate(W, H); rg.rotate(-Math.PI); }
      else { rc.width = H; rc.height = W; rg.translate(rc.width, 0); rg.rotate(-Math.PI * 1.5); }
      rg.drawImage(cv, 0, 0);
      cv = rc;
    }
    var png = await new Promise(function (r) {
      cv.toBlob(function (b) { b.arrayBuffer().then(function (a) { r(new Uint8Array(a)); }); }, 'image/png');
    });
    return { png: png, w: W / S, h: H / S, pxW: cv.width, pxH: cv.height };
  }

  /* 图片水印的第一跳：把用户挑的那张图交给浏览器解码。
     只认「浏览器解得出来」的东西（PNG / JPG / GIF 首帧 / WebP / BMP），解码失败就抛人话——
     真正进 PDF 的是下面重新烘出来的那张 PNG，所以原件是什么编码并不影响产物。 */
  async function decodeImage(u8) {
    var mime = 'image/png';
    if (u8[0] === 0xFF && u8[1] === 0xD8) mime = 'image/jpeg';
    else if (u8[0] === 0x47 && u8[1] === 0x49) mime = 'image/gif';
    else if (u8[0] === 0x42 && u8[1] === 0x4D) mime = 'image/bmp';
    try {
      var bmp = await createImageBitmap(new Blob([u8], { type: mime }));
    } catch (e) {
      throw new Error('这张图片读不出来，换成 PNG 或 JPG 再试');
    }
    if (!bmp.width || !bmp.height) { bmp.close && bmp.close(); throw new Error('这张图片读不出来，换成 PNG 或 JPG 再试'); }
    return bmp;
  }

  /* 图片水印：把解码出来的图按斜度与不透明度烘到一张透明底 PNG 上，与 rasterStrip 同一套语义——
     返回的 w / h 是「显示方向上」那一块的尺寸（磅，已含斜出去的外框），pxW / pxH 是烘出来那张图的像素。
     采样刻意不超原件细节：按 3 磅/像素算，源图没那么多像素就照源图来；整张再封顶 120 万像素，
     免得有人拿一张 4000×3000 的照片当 logo，把产物撑成几十 MB。 */
  async function rasterLogo(bitmap, opacity, angle, widthPt, rot) {
    var srcW = bitmap.width, srcH = bitmap.height;
    var h0 = widthPt * srcH / srcW;
    var rad = angle * Math.PI / 180, ca = Math.abs(Math.cos(rad)), sa = Math.abs(Math.sin(rad));
    var w = widthPt * ca + h0 * sa, h = widthPt * sa + h0 * ca;
    var S = Math.max(1, Math.min(3, srcW / widthPt));
    var cap = Math.sqrt(1200000 / Math.max(1, w * h));
    if (S > cap) S = Math.max(0.5, cap);
    var W = Math.max(1, Math.round(w * S)), H = Math.max(1, Math.round(h * S));
    var cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    var g = cv.getContext('2d');
    g.translate(W / 2, H / 2);
    g.rotate(-rad);
    g.globalAlpha = opacity;
    g.imageSmoothingEnabled = true;
    if ('imageSmoothingQuality' in g) g.imageSmoothingQuality = 'high';
    var dw = widthPt * S, dh = h0 * S;
    g.drawImage(bitmap, -dw / 2, -dh / 2, dw, dh);
    if (rot) {                                  // 与文字条同一套预旋：贴上去在屏幕上才是正着可读的
      var rc = document.createElement('canvas');
      var rg = rc.getContext('2d');
      if (rot === 90) { rc.width = H; rc.height = W; rg.translate(0, rc.height); rg.rotate(-Math.PI / 2); }
      else if (rot === 180) { rc.width = W; rc.height = H; rg.translate(W, H); rg.rotate(-Math.PI); }
      else { rc.width = H; rc.height = W; rg.translate(rc.width, 0); rg.rotate(-Math.PI * 1.5); }
      rg.drawImage(cv, 0, 0);
      cv = rc;
    }
    var png = await new Promise(function (r) {
      cv.toBlob(function (b) { b.arrayBuffer().then(function (a) { r(new Uint8Array(a)); }); }, 'image/png');
    });
    return { png: png, w: w, h: h, pxW: cv.width, pxH: cv.height };
  }

  /* MediaBox 才是没转过的尺寸；getWidth/getHeight 已经按 /Rotate 换过轴了 */
  function mediaWH(page) {
    try {
      var mb = page.node.MediaBox();
      var n = function (v) { return typeof v === 'number' ? v : (v && v.number != null ? v.number : parseFloat(String(v))); };
      var x0 = n(mb.get(0)), y0 = n(mb.get(1)), x1 = n(mb.get(2)), y1 = n(mb.get(3));
      if (!isNum(x0) || !isNum(y0) || !isNum(x1) || !isNum(y1)) throw new Error('bad mediabox');
      return { x0: x0, y0: y0, W: x1 - x0, H: y1 - y0 };
    } catch (e) {
      return { x0: 0, y0: 0, W: page.getWidth(), H: page.getHeight() };
    }
  }

  /* 屏幕上真正看得见的那块 = CropBox（没有就等于 MediaBox，pdf-lib 已经兜好了）。
     注意 pdf-lib 的 getCropBox/getMediaBox 返回的是 {x,y,width,height} 对象，不是数组。 */
  function visibleWH(page) {
    var r = null;
    try { r = page.getCropBox(); } catch (e) { r = null; }
    if (!r || !isNum(r.width) || !isNum(r.height) || r.width <= 0 || r.height <= 0) return mediaWH(page);
    return { x0: isNum(r.x) ? r.x : 0, y0: isNum(r.y) ? r.y : 0, W: r.width, H: r.height };
  }
  function isNum(v) { return typeof v === 'number' && isFinite(v); }

  /* 显示坐标里的一个矩形 → 用户空间矩形。显示坐标：原点在该页显示后的左下角、y 向上、
     尺寸就是你在屏幕上看到的宽高。/Rotate 是「把可见框的左上角挪到原点后顺时针转」，
     所以四个角度各一套映射 —— 盖章和裁剪共用这一份。 */
  function dispRectToUser(box, rot, ax, ay, w, h) {
    var p1, p2;
    if (rot === 0) { p1 = [box.x0 + ax, box.y0 + ay]; p2 = [box.x0 + ax + w, box.y0 + ay + h]; }
    else if (rot === 90) { p1 = [box.x0 + box.W - ay - h, box.y0 + ax]; p2 = [box.x0 + box.W - ay, box.y0 + ax + w]; }
    else if (rot === 180) { p1 = [box.x0 + box.W - ax - w, box.y0 + box.H - ay - h]; p2 = [box.x0 + box.W - ax, box.y0 + box.H - ay]; }
    else { p1 = [box.x0 + ay, box.y0 + box.H - ax - w]; p2 = [box.x0 + ay + h, box.y0 + box.H - ax]; }
    return {
      x: Math.min(p1[0], p2[0]), y: Math.min(p1[1], p2[1]),
      width: Math.abs(p2[0] - p1[0]), height: Math.abs(p2[1] - p1[1])
    };
  }

  /* 背景层：把水印垫到正文下面。page.drawImage 只会往内容流末尾追加（= 盖在正文上），
     所以这里自己拼一段 q/cm/Do/Q，作为新内容流插在 /Contents 数组最前面。
     原有的内容流一个字节都不碰；页上已有资源也照旧，只是多挂一个 XObject。 */
  function prependBackLayer(page, doc, img, rects) {
    var node = page.node;
    var name = String(node.newXObject('PTwm', img.ref));
    var ops = [];
    for (var i = 0; i < rects.length; i++) {
      var r = rects[i];
      ops.push('q', r.width.toFixed(4) + ' 0 0 ' + r.height.toFixed(4) + ' ' + r.x.toFixed(4) + ' ' + r.y.toFixed(4) + ' cm', name + ' Do', 'Q');
    }
    var ref = doc.context.register(doc.context.stream(ops.join('\n')));
    node.normalizedEntries().Contents.insert(0, ref);
  }

  /* ---------- 区域抹字（按坐标圈一块）要用的三样：矩阵、数值读取、字宽表 ---------- */

  function matMul(m, n) {
    return [
      m[0] * n[0] + m[2] * n[1],
      m[1] * n[0] + m[3] * n[1],
      m[0] * n[2] + m[2] * n[3],
      m[1] * n[2] + m[3] * n[3],
      m[0] * n[4] + m[2] * n[5] + m[4],
      m[1] * n[4] + m[3] * n[5] + m[5]
    ];
  }
  function matPoint(m, x, y) {
    return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  }
  /* 读一个数字对象：读不出就是 NaN（别用 pdfNum，它把读不出当 0，字宽表里 0 是合法值） */
  function numAt(L, ctx, v) {
    v = derefObj(L, ctx, v);
    if (v == null) return NaN;
    if (typeof v === 'number') return isFinite(v) ? v : NaN;
    if (typeof v.asNumber === 'function') { var a = v.asNumber(); return isFinite(a) ? a : NaN; }
    var n = Number(String(v));
    return isFinite(n) ? n : NaN;
  }

  /* 每个码位多宽、字身多高：Type0 认 /DW + /W（码位就是 CID），简单字体认 /FirstChar + /Widths（码位就是那个字节）。
     一张表都读不出来就按「一个字一整 em」估（approx=true）——估大了只会多抹半行，估小了才会漏抹，方向宁可偏大。
     行宽（/Ascent /Descent）只用来定上下边界，缺了按 0.88 / -0.12 em。竖排（/WMode 1）认出来，另外走一套轴。 */
  async function fontWidths(L, ctx, obj) {
    var fw = { dw: 1000, asc: 880, desc: -120, at: {}, ranges: [], approx: true, wmode: 0 };
    var fd = obj && obj.dict ? obj.dict : obj;
    if (!fd || typeof fd.get !== 'function') return fw;
    var src = fd;
    if (String(fd.get(L.PDFName.of('Subtype')) || '') === '/Type0') {
      if (numAt(L, ctx, dictGet(L, fd, 'WMode')) === 1) fw.wmode = 1;
      var dfs = derefObj(L, ctx, dictGet(L, fd, 'DescendantFonts'));
      if (dfs && typeof dfs.size === 'function' && dfs.size()) dfs = derefObj(L, ctx, dfs.get(0));
      if (dfs && typeof dfs.get === 'function') src = dfs;
      var dw = numAt(L, ctx, dictGet(L, src, 'DW'));
      if (isNum(dw) && dw > 0 && dw <= 4000) fw.dw = dw;
      var wl = derefObj(L, ctx, dictGet(L, src, 'W'));
      if (wl && typeof wl.size === 'function') {
        var i = 0, n = wl.size();
        while (i + 1 < n) {
          var c1 = numAt(L, ctx, wl.get(i));
          var second = derefObj(L, ctx, wl.get(i + 1));
          if (!isNum(c1)) { i++; continue; }
          if (second && typeof second.size === 'function') {
            for (var k = 0; k < second.size(); k++) {
              var v0 = numAt(L, ctx, second.get(k));
              if (isNum(v0)) fw.at[c1 + k] = v0;
            }
            fw.approx = false;
            i += 2; continue;
          }
          var wv = numAt(L, ctx, second), c2 = numAt(L, ctx, wl.get(i + 2));
          if (isNum(wv) && isNum(c2)) {
            fw.ranges.push([c1, c2, wv]);
            fw.approx = false;
            i += 3; continue;
          }
          i += 2;
        }
      }
    } else {
      var ws = derefObj(L, ctx, dictGet(L, fd, 'Widths'));
      if (ws && typeof ws.size === 'function' && ws.size()) {
        var fc = numAt(L, ctx, dictGet(L, fd, 'FirstChar'));
        if (!isNum(fc)) fc = 32;
        for (var j = 0; j < ws.size(); j++) {
          var v = numAt(L, ctx, ws.get(j));
          fw.at[fc + j] = isNum(v) ? v : fw.dw;
        }
        fw.approx = false;
      }
    }
    var dsc = derefObj(L, ctx, dictGet(L, src, 'FontDescriptor'));
    if (dsc && typeof dsc.get === 'function') {
      var a = numAt(L, ctx, dictGet(L, dsc, 'Ascent')), d = numAt(L, ctx, dictGet(L, dsc, 'Descent'));
      if (isNum(a) && a > 0 && a <= 4000) fw.asc = a;
      if (isNum(d) && d >= -4000 && d <= 0) fw.desc = d;
    }
    return fw;
  }
  function widthOfCode(fw, code) {
    var v = fw.at[code];
    if (isNum(v)) return v;
    for (var i = 0; i < fw.ranges.length; i++) {
      if (code >= fw.ranges[i][0] && code <= fw.ranges[i][1]) return fw.ranges[i][2];
    }
    return fw.dw;
  }

  /* texts[i] = 第 i 页要盖的字（空或 null 跳过）。opts: {pos:'bl'|'br'|'tl'|'tr', size, margin} */
  async function stampPages(out, texts, opts) {    opts = opts || {};
    var size = opts.size || 7;
    var margin = opts.margin == null ? 6 : opts.margin;
    var pos = opts.pos || 'br';
    var cache = new Map();
    var pages = out.getPages();
    for (var i = 0; i < pages.length; i++) {
      var t = texts[i];
      if (!t) continue;
      PT.checkCancel();
      var page = pages[i];
      var rot = (((page.getRotation().angle || 0) % 360) + 360) % 360;
      var m = visibleWH(page);
      var key = t + ' ' + rot + ' ' + size;
      var im = cache.get(key);
      if (!im) { im = await stampImage(out, t, rot, size); cache.set(key, im); }
      var w = im.stripW, h = im.stripH;
      var Dw = (rot % 180) ? m.H : m.W, Dh = (rot % 180) ? m.W : m.H;   // 显示出来的宽高
      var ax = (pos === 'br' || pos === 'tr') ? Dw - margin - w : margin;
      var ay = (pos === 'tl' || pos === 'tr') ? Dh - margin - h : margin;
      page.drawImage(im.img, dispRectToUser(m, rot, ax, ay, w, h));
    }
  }

  /* 裁剪：crops[i] = {l,t,r,b}（**显示方向**的页边留白，单位 pt），null / 缺省 = 这一页不动。
     只写 CropBox，MediaBox 和内容流一个字都不改 —— 裁掉的像素还在文件里，随时能裁回来。 */
  async function cropPages(out, crops) {
    if (!crops) return;
    var pages = out.getPages();
    for (var i = 0; i < pages.length; i++) {
      var cr = crops[i];
      if (!cr) continue;
      PT.checkCancel();
      var page = pages[i];
      var rot = (((page.getRotation().angle || 0) % 360) + 360) % 360;
      var vb = visibleWH(page), mb = mediaWH(page);
      var Dw = (rot % 180) ? vb.H : vb.W, Dh = (rot % 180) ? vb.W : vb.H;
      var lim = function (v, s) { return Math.max(0, Math.min(v || 0, s - 1)); };
      var l = lim(cr.l, Dw), r = lim(cr.r, Dw), t = lim(cr.t, Dh), b = lim(cr.b, Dh);
      if (Dw - l - r < 8 || Dh - t - b < 8) throw new Error('第 ' + (i + 1) + ' 页裁过头了，剩下的页面不到 8 磅');
      var rect = dispRectToUser(vb, rot, l, b, Dw - l - r, Dh - t - b);
      // CropBox 必须落在 MediaBox 里面，不然有的阅读器直接报错
      var x0 = Math.max(rect.x, mb.x0), y0 = Math.max(rect.y, mb.y0);
      var x1 = Math.min(rect.x + rect.width, mb.x0 + mb.W), y1 = Math.min(rect.y + rect.height, mb.y0 + mb.H);
      page.setCropBox(x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0));
    }
  }

  /* ---------------- 压缩：只重压内嵌图片 ---------------- */

  function pdfNum(v) {
    if (v == null) return 0;
    if (typeof v === 'number') return isFinite(v) ? v : 0;
    if (typeof v.asNumber === 'function') { var a = v.asNumber(); return isFinite(a) ? a : 0; }
    var n = Number(String(v));
    return isFinite(n) ? n : 0;
  }

  function dictGet(L, obj, name) {
    var d = (obj && obj.dict) ? obj.dict : obj;
    try { return d && typeof d.get === 'function' ? d.get(L.PDFName.of(name)) : null; } catch (e) { return null; }
  }

  function derefObj(L, ctx, v) { return v instanceof L.PDFRef ? ctx.lookup(v) : v; }

  /* ---------- 表单字段：解码 → 读树 → 写值（读写共用同一棵树） ---------- */

  /* PDF 里的「文字」有三套编码，而且可能混在同一份文件里：Acrobat 写带 BOM 的 UTF-16BE，
     MuPDF 把字段名 /T 写成**没有 BOM 的 UTF-8** 十六进制串，老文件用 PDFDocEncoding 单字节。
     pdf-lib 的 decodeText() 只认第一和第三种，遇到 MuPDF 那种 UTF-8 会解成 latin1 乱码
     （「占位姓名」→「å“€ä½“å§ﬁå’“」）。所以一律先按序列化形态取出原始字节，
     再按 BOM → 严格 UTF-8 → 单字节 的顺序试，三套都认。 */
  function hexToBytes(h) {
    if (/[^0-9a-fA-F]/.test(h)) return null;
    if (h.length % 2) h += '0';
    var out = new Uint8Array(h.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
    return out;
  }
  function escBytes(s) {
    var arr = [], i = 0;
    while (i < s.length) {
      var c = s.charAt(i);
      if (c !== '\\') { arr.push(s.charCodeAt(i) & 0xff); i++; continue; }
      var n = s.charAt(i + 1);
      if (n >= '0' && n <= '7') {
        var oct = '';
        for (var k = 0; k < 3 && s.charAt(i + 1 + k) >= '0' && s.charAt(i + 1 + k) <= '7'; k++) oct += s.charAt(i + 1 + k);
        arr.push(parseInt(oct, 8) & 0xff); i += 1 + oct.length; continue;
      }
      var map = { n: 10, r: 13, t: 9, b: 8, f: 12, '(': 40, ')': 41, '\\': 92 };
      if (Object.prototype.hasOwnProperty.call(map, n)) { arr.push(map[n]); i += 2; continue; }
      if (n === '\n' || n === '\r') { i += 2; continue; }
      arr.push(n.charCodeAt(0) & 0xff); i += 2;
    }
    return Uint8Array.from(arr);
  }
  function objRawBytes(L, v) {
    if (!v) return null;
    var s;
    try { s = String(v); } catch (e) { return null; }
    if (v instanceof L.PDFHexString) return hexToBytes(s.replace(/^<+|>+$/g, '').replace(/\s+/g, ''));
    if (v instanceof L.PDFName) {
      /* 名字里的 # 永远是转义：MuPDF 把「女」这个勾选状态写成 /#E5#A5#B3 */
      var body = s.charAt(0) === '/' ? s.slice(1) : s, arr = [];
      for (var j = 0; j < body.length; j++) {
        if (body.charAt(j) === '#' && j + 2 < body.length) {
          var hh = parseInt(body.substr(j + 1, 2), 16);
          if (hh === hh) { arr.push(hh); j += 2; continue; }
        }
        arr.push(body.charCodeAt(j) & 0xff);
      }
      return Uint8Array.from(arr);
    }
    if (v instanceof L.PDFString) return escBytes(s.replace(/^\s*\(/, '').replace(/\)\s*$/, ''));
    return null;
  }
  function utf8Strict(b) {
    var i = 0, out = '';
    while (i < b.length) {
      var c = b[i];
      var need = c < 0x80 ? 0 : (c >= 0xc2 && c <= 0xdf) ? 1 : (c >= 0xe0 && c <= 0xef) ? 2 : (c >= 0xf0 && c <= 0xf4) ? 3 : -1;
      if (need < 0 || i + need >= b.length + need) return null;
      var cp = c < 0x80 ? c : (c & (0x7f >> need));
      for (var k = 1; k <= need; k++) {
        var cc = b[i + k];
        if ((cc & 0xc0) !== 0x80) return null;
        cp = (cp << 6) | (cc & 0x3f);
      }
      if (need === 1 && cp < 0x80) return null;
      if (need === 2 && cp < 0x800) return null;
      if (need === 3 && cp < 0x10000) return null;
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null;
      out += String.fromCodePoint(cp);
      i += need + 1;
    }
    return out;
  }
  function formText(L, v) {
    v = v == null ? null : v;
    if (!v) return '';
    var b = objRawBytes(L, v);
    if (!b || !b.length) return '';
    if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
      var s = '';
      for (var i = 2; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i] << 8) | b[i + 1]);
      return s;
    }
    if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) {
      var s2 = '';
      for (var j = 2; j + 1 < b.length; j += 2) s2 += String.fromCharCode(b[j] | (b[j + 1] << 8));
      return s2;
    }
    var u = utf8Strict(b);
    if (u !== null) return u;
    try { return v.decodeText ? v.decodeText() : ''; } catch (e) { return ''; }
  }
  function arrItems(v) {
    if (!v || typeof v.size !== 'function') return [];
    var o = [];
    for (var i = 0; i < v.size(); i++) o.push(v.get(i));
    return o;
  }

  /* 读出一棵 AcroForm 字段树。按钮的可选状态一律从子控件 /AP /N 的**已有键对象**里取：
     pdf-lib 构造名字对象时按 latin1 截断，L.PDFName.of('男') 会写出 /#7537（错字），
     所以中文状态名只能复用文件里那一个对象，不能自己造。 */
  function readForm(L, ctx, doc) {
    var pageNodes = doc.getPages(), pageNo = [];
    for (var i = 0; i < pageNodes.length; i++) pageNo.push(pageNodes[i].node);
    function pageOf(d) { return d ? pageNo.indexOf(d) + 1 : 0; }
    var root = derefObj(L, ctx, ctx.trailerInfo && ctx.trailerInfo.Root);
    var acro = root ? derefObj(L, ctx, dictGet(L, root, 'AcroForm')) : null;
    var fields = [], seen = new WeakSet();

    function numOf(v) { var n = Number(String(formText(L, v) || String(v))); return isFinite(n) ? n : 0; }
    function statesOf(dict) {
      var on = [], off = null;
      var kids = arrItems(derefObj(L, ctx, dictGet(L, dict, 'Kids')));
      for (var a = 0; a < kids.length; a++) {
        var kd = derefObj(L, ctx, kids[a]);
        if (!kd || typeof kd.get !== 'function') continue;
        var ap = derefObj(L, ctx, dictGet(L, kd, 'AP'));
        var n = ap ? derefObj(L, ctx, dictGet(L, ap, 'N')) : null;
        if (!n || typeof n.entries !== 'function') continue;
        var es = n.entries();
        for (var b = 0; b < es.length; b++) {
          var key = es[b][0], txt = formText(L, key);
          if (txt === 'Off') { if (!off) off = key; continue; }
          if (txt) on.push({ text: txt, obj: key, kid: kd });
        }
      }
      return { on: on, off: off };
    }
    function optionsOf(dict) {
      var arr = derefObj(L, ctx, dictGet(L, dict, 'Opt')), out = [];
      if (!arr) return out;
      for (var i = 0; i < arr.size(); i++) {
        var e = derefObj(L, ctx, arr.get(i));
        if (e && typeof e.size === 'function') {
          var ex = e.get(0), di = e.size() > 1 ? e.get(1) : e.get(0);
          out.push({ export: formText(L, ex), display: formText(L, di), obj: e });
        } else {
          var t = formText(L, e);
          out.push({ export: t, display: t, obj: e });
        }
      }
      return out;
    }
    function valueOf(dict, ft) {
      var raw = dictGet(L, dict, 'V');
      if (raw == null) raw = dictGet(L, dict, 'DV');
      var v = derefObj(L, ctx, raw);
      if (v == null) {
        var kids = arrItems(derefObj(L, ctx, dictGet(L, dict, 'Kids')));
        for (var i = 0; i < kids.length && v == null; i++) {
          var kd = derefObj(L, ctx, kids[i]);
          v = kd ? derefObj(L, ctx, dictGet(L, kd, 'AS')) : null;
        }
      }
      if (v == null) return { text: '', texts: [] };
      if (ft === 'Ch' && v && typeof v.size === 'function') {
        var list = [];
        for (var j = 0; j < v.size(); j++) list.push(formText(L, derefObj(L, ctx, v.get(j))));
        return { text: list.join('、'), texts: list };
      }
      var t = formText(L, v);
      return { text: t, texts: t ? [t] : [] };
    }
    function walk(list, prefix, depth) {
      for (var i = 0; i < list.length; i++) {
        var d = derefObj(L, ctx, list[i]);
        if (!d || typeof d.get !== 'function' || seen.has(d)) continue;
        seen.add(d);
        if (depth > 12) { fields.push({ bad: '表单层级超过 12 层，下面的字段没读' }); break; }
        var name = formText(L, dictGet(L, d, 'T'));
        var full = prefix ? (prefix + '.' + name) : name;
        var ftRaw = dictGet(L, d, 'FT');
        var ft = ftRaw ? String(formText(L, ftRaw) || String(ftRaw).replace(/^\//, '')) : '';
        ft = ft.replace(/^\//, '');
        var kids = arrItems(derefObj(L, ctx, dictGet(L, d, 'Kids')));
        if (!ft) {
          if (kids.length) { walk(kids, full, depth + 1); continue; }
          ft = 'Unknown';
        }
        var flags = numOf(dictGet(L, d, 'Ff'));
        var pg = pageOf(derefObj(L, ctx, dictGet(L, d, 'P')));
        if (!pg) {
          for (var k = 0; !pg && k < kids.length; k++) {
            var kd = derefObj(L, ctx, kids[k]);
            pg = pageOf(kd ? derefObj(L, ctx, dictGet(L, kd, 'P')) : null);
          }
        }
        var apCount = 0;
        for (var m = 0; m < kids.length; m++) {
          var kd2 = derefObj(L, ctx, kids[m]);
          if (kd2 && dictGet(L, kd2, 'AP')) apCount++;
        }
        var val = valueOf(d, ft);
        fields.push({
          dict: d, name: name, full: full, ft: ft, flags: flags, page: pg, kids: kids.length, ap: apCount,
          readOnly: !!(flags & 2), required: !!(flags & 4), noExport: !!(flags & 8),
          multiline: ft === 'Tx' && !!(flags & 4096), password: ft === 'Tx' && !!(flags & 8192),
          comb: ft === 'Tx' && !!(flags & 16777216), fileSelect: ft === 'Tx' && !!(flags & 1048576),
          radio: ft === 'Btn' && !!(flags & 32768), pushbutton: ft === 'Btn' && !!(flags & 65536),
          multiselect: ft === 'Ch' && !!(flags & 4194304),
          states: (ft === 'Btn') ? statesOf(d) : { on: [], off: null },
          options: (ft === 'Ch') ? optionsOf(d) : [],
          value: val.text, values: val.texts,
          maxLen: numOf(dictGet(L, d, 'MaxLen'))
        });
      }
    }
    if (acro && typeof acro.get === 'function') walk(arrItems(derefObj(L, ctx, dictGet(L, acro, 'Fields'))), '', 0);
    var ne = dictGet(L, acro || {}, 'NeedAppearances');
    return {
      root: root, acro: acro, fields: fields, pages: pageNodes.length,
      xfa: acro ? dictGet(L, acro, 'XFA') != null : false,
      needAppearances: ne == null ? null : (String(ne) === 'true'),
      sigFlags: root ? numOf(dictGet(L, root, 'SigFlags')) : 0
    };
  }

  /* PDF 里的 FlateDecode 是 zlib 包装；浏览器自带解压器，不必再带一份 pako */
  async function inflateZlib(u8) {
    if (typeof DecompressionStream === 'undefined' || typeof Blob === 'undefined') return null;
    var kinds = ['deflate', 'deflate-raw'];
    for (var i = 0; i < kinds.length; i++) {
      try {
        var s = new Blob([u8]).stream().pipeThrough(new DecompressionStream(kinds[i]));
        return new Uint8Array(await new Response(s).arrayBuffer());
      } catch (e) { /* 换下一种口径再试 */ }
    }
    return null;
  }

  /* Flate 反向：内容流改完之后按原样压回去（没有 CompressionStream 就退回不压缩） */
  async function deflateZlib(u8) {
    if (typeof CompressionStream === 'undefined' || typeof Blob === 'undefined') return null;
    try {
      var s = new Blob([u8]).stream().pipeThrough(new CompressionStream('deflate'));
      return new Uint8Array(await new Response(s).arrayBuffer());
    } catch (e) { return null; }
  }

  /* ---------- 字体瘦身（子集化）----------
     口径是刻意保守的：**只删字形轮廓，不重编号**。GID 一个都不动，所以 /cmap、/W、
     /CIDToGIDMap 和内容流里已经写死的编码字节全都照旧有效；代价是 /loca 保持原尺寸。
     重编号能再省一点，但那要同时重写 cmap 与整份内容流，错一处就是满篇豆腐块。 */
  var TTF_DROP = { hdmx: 1, LTSH: 1, VDMX: 1, MERG: 1, meta: 1, EBDT: 1, EBLC: 1, EBSC: 1, DSIG: 1 };

  function b16(a, i) { return (a[i] << 8) | a[i + 1]; }
  function b32(a, i) { return ((a[i] << 24) | (a[i + 1] << 16) | (a[i + 2] << 8) | a[i + 3]) >>> 0; }
  function put16(a, i, v) { a[i] = (v >> 8) & 255; a[i + 1] = v & 255; }
  function put32(a, i, v) { a[i] = (v >>> 24) & 255; a[i + 1] = (v >>> 16) & 255; a[i + 2] = (v >>> 8) & 255; a[i + 3] = v & 255; }
  function sum32(a, off, len) {
    var s = 0;
    for (var i = off; i < off + len; i += 4) {
      s = (s + ((((a[i] || 0) << 24) | ((a[i + 1] || 0) << 16) | ((a[i + 2] || 0) << 8) | (a[i + 3] || 0)) >>> 0)) >>> 0;
    }
    return s;
  }

  /* 按「用得到的字形」把一份 TrueType 缩小。认不出结构就返回 null，让上层原样交出。 */
  function subsetTTF(data, usedBits) {
    if (!data || data.length < 20) return null;
    var ver = b32(data, 0);
    if (ver !== 0x00010000 && ver !== 0x74727565) return null;   // 只有 TrueType 轮廓；CFF（FontFile3）另说
    var n = b16(data, 4);
    if (n < 4 || data.length < 12 + n * 16) return null;
    var tabs = [], i, g;
    for (i = 0; i < n; i++) {
      var o = 12 + 16 * i;
      tabs.push({ tag: String.fromCharCode(data[o], data[o + 1], data[o + 2], data[o + 3]),
                  off: b32(data, o + 8), len: b32(data, o + 12) });
    }
    var byTag = {};
    for (i = 0; i < tabs.length; i++) byTag[tabs[i].tag] = tabs[i];
    if (!byTag.head || !byTag.maxp || !byTag.loca || !byTag.glyf) return null;
    var head = byTag.head, maxp = byTag.maxp, locaT = byTag.loca, glyf = byTag.glyf;
    if (head.len < 54 || maxp.len < 6 || glyf.len < 2) return null;
    var numGlyphs = b16(data, maxp.off + 4);
    var longLoca = b16(data, head.off + 50) !== 0;
    if (!numGlyphs || numGlyphs > 65535) return null;
    var locaLen = (numGlyphs + 1) * (longLoca ? 4 : 2);
    if (locaT.len < locaLen) return null;
    function loc(k) { return longLoca ? b32(data, locaT.off + k * 4) : b16(data, locaT.off + k * 2) * 2; }
    for (var k = 0; k <= numGlyphs; k++) if (loc(k) > glyf.len) return null;   // loca 越界 = 这份字体本身就不干净

    /* 留下的字形 = 用到的 + .notdef + 复合字形引用到的构件，逐层闭包。
       （简单字体一个字节可能经字体自带 cmap 指到任意 GID，那种字体上层直接不做） */
    var keep = new Uint8Array(numGlyphs), stack = [];
    function push(gi) { if (gi >= 0 && gi < numGlyphs && !keep[gi]) { keep[gi] = 1; stack.push(gi); } }
    push(0);
    for (g = 0; g < 65536; g++) if (usedBits[g]) push(g);
    while (stack.length) {
      var cur = stack.pop(), s0 = loc(cur), e0 = loc(cur + 1);
      if (e0 <= s0) continue;
      var go = glyf.off + s0, last = glyf.off + e0;
      if (go + 10 > data.length) return null;
      var nc = b16(data, go); if (nc > 0x7fff) nc -= 0x10000;
      if (nc >= 0) continue;
      var p = go + 10, first = true, guard = 0;
      for (;;) {
        if (p + 4 > last) return null;
        var flags = b16(data, p), gi = b16(data, p + 2);
        push(gi);
        p += 4;
        p += (first ? (flags & 1) : (flags & 2)) ? 4 : 2;
        first = false;
        if (flags & 8) p += 2; else if (flags & 64) p += 4; else if (flags & 128) p += 4;
        if (!(flags & 32)) break;
        if (++guard > 8192) return null;
      }
    }

    var sizes = [], total = 0, keptNum = 0;
    for (g = 0; g < numGlyphs; g++) {
      var raw = loc(g + 1) - loc(g);
      if (raw < 0) return null;                       // loca 不单调，不敢猜
      var pad = keep[g] ? (raw % 2 ? raw + 1 : raw) : 0;
      sizes.push(pad); total += pad; if (keep[g]) keptNum++;
    }
    var newGlyf = new Uint8Array(total), w = 0;
    for (g = 0; g < numGlyphs; g++) {
      if (keep[g]) newGlyf.set(data.subarray(glyf.off + loc(g), glyf.off + loc(g) + (loc(g + 1) - loc(g))), w);
      w += sizes[g];
    }
    var newLoca = new Uint8Array(locaLen), acc = 0;
    for (g = 0; g <= numGlyphs; g++) {
      if (longLoca) put32(newLoca, g * 4, acc); else put16(newLoca, g * 2, acc >> 1);
      if (g < numGlyphs) acc += sizes[g];
    }

    var list = [], dropped = [];
    for (i = 0; i < tabs.length; i++) {
      var t = tabs[i], body;
      if (TTF_DROP[t.tag]) { dropped.push(t.tag); continue; }
      if (t.tag === 'glyf') body = newGlyf;
      else if (t.tag === 'loca') body = newLoca;
      else if (t.tag === 'head') { body = new Uint8Array(data.subarray(t.off, t.off + t.len)); put32(body, 8, 0); }
      else body = data.subarray(t.off, t.off + t.len);
      list.push({ tag: t.tag, body: body });
    }
    var headPos = -1;
    for (i = 0; i < list.length; i++) if (list[i].tag === 'head') headPos = i;
    if (headPos < 0) return null;

    var units = 1, sel = 0;
    while (units * 2 <= list.length) { units *= 2; sel++; }
    var dirSize = 12 + list.length * 16, pos = dirSize, pads = [];
    for (i = 0; i < list.length; i++) {
      pads.push(pos);
      pos += (list[i].body.length + 3) & ~3;
    }
    var fin = new Uint8Array(pos);
    put32(fin, 0, ver); put16(fin, 4, list.length);
    put16(fin, 6, units * 16); put16(fin, 8, sel); put16(fin, 10, list.length * 16 - units * 16);
    for (i = 0; i < list.length; i++) {
      var bd = list[i].body, pl = (bd.length + 3) & ~3, tag = list[i].tag;
      for (var c3 = 0; c3 < 4; c3++) fin[12 + i * 16 + c3] = tag.charCodeAt(c3) || 32;
      put32(fin, 12 + i * 16 + 4, sum32(bd, 0, pl));
      put32(fin, 12 + i * 16 + 8, pads[i]);
      put32(fin, 12 + i * 16 + 12, bd.length);
      fin.set(bd, pads[i]);
    }
    /* head.checkSumAdjustment：先把这一格清成 0 求全文件校验和，再写回差值 */
    var adjOff = pads[headPos] + 8;
    put32(fin, adjOff, 0);
    put32(fin, adjOff, (0xb1b0afba - sum32(fin, 0, pos)) >>> 0);
    if (fin.length >= data.length) return null;         // 没省就不叫瘦身
    return { data: fin, kept: keptNum, glyphs: numGlyphs, dropped: dropped };
  }

  /* ---------- 内容流词法（页面抹字用）----------
     只认得「字符串操作数的字节范围」，不解析串里的内容——那些字节是按字体编码过的，
     按字符去切一定会切错。内联图像的二进制段必须整段跳过，否则会被当成一堆 token。 */
  var WS_B = { 0: 1, 9: 1, 10: 1, 12: 1, 13: 1, 32: 1 };
  function isDelimB(c) {
    return !!WS_B[c] || c === 40 || c === 41 || c === 60 || c === 62 ||
      c === 91 || c === 93 || c === 123 || c === 125 || c === 47;
  }
  function asciiSlice(u8, a, b) {
    var s = '';
    for (var i = a; i < b; i++) s += String.fromCharCode(u8[i] < 128 ? u8[i] : 63);
    return s;
  }
  function lexContent(u8) {
    var toks = [], i = 0, n = u8.length;
    while (i < n) {
      var c = u8[i];
      if (WS_B[c]) { i++; continue; }
      if (c === 37) { while (i < n && u8[i] !== 10 && u8[i] !== 13) i++; continue; }
      if (c === 40) {
        var a0 = i; i++; var depth = 1;
        while (i < n) {
          var d = u8[i];
          if (d === 92) { i += 2; continue; }
          if (d === 40) { depth++; i++; continue; }
          if (d === 41) { depth--; i++; if (depth <= 0) break; continue; }
          i++;
        }
        toks.push({ t: 'str', a: a0, b: i });
        continue;
      }
      if (c === 60 && u8[i + 1] !== 60) {
        var a1 = i; i++;
        while (i < n && u8[i] !== 62) i++;
        if (i < n) i++;
        toks.push({ t: 'str', a: a1, b: i });
        continue;
      }
      if (c === 91) { toks.push({ t: 'open', a: i }); i++; continue; }
      if (c === 93) { toks.push({ t: 'close', a: i }); i++; continue; }
      if (c === 123 || c === 125 || c === 62) { toks.push({ t: 'x', a: i }); i++; continue; }
      if (c === 47) {
        var a2 = i; i++;
        while (i < n && !isDelimB(u8[i])) i++;
        toks.push({ t: 'name', a: a2, b: i, v: asciiSlice(u8, a2 + 1, i) });
        continue;
      }
      var a3 = i;
      while (i < n && !isDelimB(u8[i])) i++;
      if (i === a3) { i++; continue; }
      var word = asciiSlice(u8, a3, i);
      if (/^[-+]?\d/.test(word) || /^\.\d/.test(word)) { toks.push({ t: 'num', a: a3, b: i }); continue; }
      toks.push({ t: 'op', a: a3, b: i, v: word });
      if (word === 'BI') {
        var k = i, id = -1;
        while (k + 1 < n) {
          if (u8[k] === 73 && u8[k + 1] === 68 && isDelimB(u8[k - 1] || 32) && (k + 2 >= n || isDelimB(u8[k + 2]))) { id = k + 2; break; }
          k++;
        }
        if (id < 0) return { toks: toks, bad: '内联图像找不到 ID' };
        var e = id, done = -1;
        while (e + 1 < n) {
          if (u8[e] === 69 && u8[e + 1] === 73 && isDelimB(u8[e - 1]) && (e + 2 >= n || isDelimB(u8[e + 2]))) { done = e + 2; break; }
          e++;
        }
        if (done < 0) return { toks: toks, bad: '内联图像找不到 EI' };
        i = done;
      }
    }
    return { toks: toks, bad: null };
  }

  /* 字符串操作数 → 原始字节：(...) 要解转义，<...> 要解十六进制。写法不认识就返回 null。 */
  function operandBytes(u8, a, b) {
    if (b - a < 2) return null;
    var open = u8[a], out = [], i = a + 1, end = b - 1;
    if (open === 40) {
      if (u8[end] !== 41) return null;
      while (i < end) {
        var c = u8[i];
        if (c !== 92) { out.push(c); i++; continue; }
        var nx = u8[i + 1];
        if (nx === 110) { out.push(10); i += 2; continue; }
        if (nx === 114) { out.push(13); i += 2; continue; }
        if (nx === 116) { out.push(9); i += 2; continue; }
        if (nx === 98) { out.push(8); i += 2; continue; }
        if (nx === 102) { out.push(12); i += 2; continue; }
        if (nx === 40 || nx === 41 || nx === 92) { out.push(nx); i += 2; continue; }
        if (nx === 10 || nx === 13) { i += 2; if (u8[i - 1] === 13 && u8[i] === 10) i++; continue; }
        if (nx >= 48 && nx <= 55) {
          var oct = '', k = i + 1;
          while (k < end && oct.length < 3 && u8[k] >= 48 && u8[k] <= 55) { oct += String.fromCharCode(u8[k]); k++; }
          var v = parseInt(oct, 8);
          if (!(v >= 0 && v <= 255)) return null;
          out.push(v); i = k; continue;
        }
        return null;
      }
      return new Uint8Array(out);
    }
    if (open === 60) {
      if (u8[end] !== 62) return null;
      var hex = '';
      for (i = a + 1; i < end; i++) { if (!WS_B[u8[i]]) hex += String.fromCharCode(u8[i]); }
      if (!/^[0-9A-Fa-f]*$/.test(hex)) return null;
      if (hex.length % 2) hex += '0';
      var arr = [];
      for (i = 0; i < hex.length; i += 2) arr.push(parseInt(hex.substr(i, 2), 16));
      return new Uint8Array(arr);
    }
    return null;
  }

  function hexUp(u8) {
    var s = '';
    for (var i = 0; i < u8.length; i++) { var h = u8[i].toString(16); s += (h.length < 2 ? '0' : '') + h; }
    return s.toUpperCase();
  }
  function hexToU8(h) {
    var a = new Uint8Array(Math.floor(h.length / 2));
    for (var i = 0; i < a.length; i++) a[i] = parseInt(h.substr(i * 2, 2), 16);
    return a;
  }
  function catU8(parts) {
    var n = 0, i;
    for (i = 0; i < parts.length; i++) n += parts[i].length;
    var out = new Uint8Array(n), off = 0;
    for (i = 0; i < parts.length; i++) { out.set(parts[i], off); off += parts[i].length; }
    return out;
  }
  function asciiToU8(s) {
    var a = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) a[i] = s.charCodeAt(i) & 255;
    return a;
  }
  function b2n(u8) { var v = 0; for (var i = 0; i < u8.length; i++) v = v * 256 + u8[i]; return v; }
  function n2b(v, len) {
    var a = new Uint8Array(len);
    for (var i = len - 1; i >= 0; i--) { a[i] = v & 255; v = Math.floor(v / 256); }
    return v ? null : a;
  }
  /* UTF-16BE 字节 → JS 字符串（成对的代理项合成一个字符） */
  function u16be(u8) {
    var s = '';
    for (var i = 0; i + 1 < u8.length; i += 2) {
      var hi = (u8[i] << 8) | u8[i + 1];
      if (hi >= 0xD800 && hi <= 0xDBFF && i + 3 < u8.length) {
        var lo = (u8[i + 2] << 8) | u8[i + 3];
        if (lo >= 0xDC00 && lo <= 0xDFFF) { s += String.fromCharCode(hi, lo); i += 2; continue; }
      }
      s += String.fromCharCode(hi);
    }
    return s;
  }

  /* /ToUnicode 对照表 → { codeLen, map:{码HEX: 文字}, partial }
     只认 bfchar 与 bfrange 两种条目；码长不齐（变长编码）整体放弃，宁可不抹也不猜。
     目标串的两种写法都得认：正规的是 4 的倍数个十六进制位（UTF-16BE 串）；
     Word 会把超出基本多文种平面的字写成一个数（例：<23c97> 就是 U+23C97），按整数读。 */
  function parseToUnicode(body) {
    var lex = lexContent(body);
    if (lex.bad) return { bad: '对照表：' + lex.bad };
    var toks = lex.toks, map = {}, lens = {}, partial = false, i = 0;
    function digsAt(k) {
      var t = toks[k];
      if (!t || t.t !== 'str' || body[t.a] !== 60 || body[t.b - 1] !== 62) return null;
      var s = '';
      for (var q = t.a + 1; q < t.b - 1; q++) { if (!WS_B[body[q]]) s += String.fromCharCode(body[q]); }
      return /^[0-9A-Fa-f]+$/.test(s) ? s.toUpperCase() : null;
    }
    function cpText(v) {
      if (!(v >= 0 && v <= 0x10FFFF)) return '';
      if (v <= 0xFFFF) return String.fromCharCode(v);
      var t = v - 0x10000;
      return String.fromCharCode(0xD800 + (t >> 10), 0xDC00 + (t & 0x3FF));
    }
    /* 十六进制目标串 → 文字；同时给出「末尾递增的基数」，供 bfrange 用 */
    function dstParts(digs) {
      if (!digs) return null;
      if (digs.length % 4 === 0 && digs.length >= 4) {
        var units = [];
        for (var q = 0; q < digs.length; q += 4) units.push(parseInt(digs.substr(q, 4), 16));
        return { units: units };
      }
      var v = parseInt(digs, 16);
      if (!isFinite(v)) return null;
      return { single: v };
    }
    function unitsText(units) {
      var s = '';
      for (var q = 0; q < units.length; q++) s += String.fromCharCode(units[q]);
      return s;
    }
    function put(srcDigs, text) {
      var key = srcDigs.length % 2 ? '0' + srcDigs : srcDigs;
      map[key] = text;
      lens[key.length / 2] = 1;
    }
    while (i < toks.length) {
      var t = toks[i];
      if (t.t !== 'op') { i++; continue; }
      if (t.v === 'usecmap') { partial = true; i++; continue; }
      if (t.v === 'begincodespacerange') {
        var j2 = i + 1;
        while (j2 + 1 < toks.length && !(toks[j2].t === 'op' && toks[j2].v === 'endcodespacerange')) {
          var cl = digsAt(j2), ch = digsAt(j2 + 1);
          if (!cl || !ch) return { bad: '对照表码位区间写法读不懂' };
          if (cl.length !== ch.length) return { bad: '对照表码位区间上下长度不一致' };
          if (cl.length % 2) cl = '0' + cl;
          lens[cl.length / 2] = 1;
          j2 += 2;
        }
        i = j2 + 1; continue;
      }
      if (t.v === 'beginbfchar') {
        var j = i + 1;
        while (j + 1 < toks.length && !(toks[j].t === 'op' && toks[j].v === 'endbfchar')) {
          var s1 = digsAt(j), d1 = digsAt(j + 1);
          if (!s1 || !d1) return { bad: '对照表 bfchar 写法读不懂' };
          var p1 = dstParts(d1);
          if (!p1) return { bad: '对照表 bfchar 目标写法读不懂' };
          put(s1, p1.single != null ? cpText(p1.single) : unitsText(p1.units));
          j += 2;
        }
        i = j + 1; continue;
      }
      if (t.v === 'beginbfrange') {
        var k = i + 1;
        while (k + 1 < toks.length && !(toks[k].t === 'op' && toks[k].v === 'endbfrange')) {
          var lo = digsAt(k), hi = digsAt(k + 1);
          if (!lo || !hi) return { bad: '对照表 bfrange 写法读不懂' };
          if (lo.length !== hi.length) return { bad: '对照表 bfrange 上下长度不一致' };
          var nLo = parseInt(lo, 16), nHi = parseInt(hi, 16);
          if (nHi < nLo) return { bad: '对照表 bfrange 区间反了' };
          if (nHi - nLo > 65535) return { bad: '对照表 bfrange 区间太大' };
          var codeBytes = (lo.length % 2 ? lo.length + 1 : lo.length) / 2;
          lens[codeBytes] = 1;
          if (toks[k + 2] && toks[k + 2].t === 'open') {
            var m = k + 3, idx = 0;
            while (m < toks.length && toks[m].t !== 'close') {
              if (toks[m].t === 'str') {
                var dv = digsAt(m);
                var vp = dv ? dstParts(dv) : null;
                if (!vp) return { bad: '对照表 bfrange 数组写法读不懂' };
                var key = (nLo + idx).toString(16).toUpperCase();
                while (key.length < codeBytes * 2) key = '0' + key;
                put(key, vp.single != null ? cpText(vp.single) : unitsText(vp.units));
                idx++;
              }
              m++;
            }
            k = m + 1; continue;
          }
          if (toks[k + 2] && toks[k + 2].t === 'str') {
            var dp = dstParts(digsAt(k + 2));
            if (!dp) return { bad: '对照表 bfrange 目标写法读不懂' };
            var baseU = dp.single != null ? dp.single
              : (dp.units.length ? dp.units[dp.units.length - 1] : 0);
            var headU = dp.single != null ? null : dp.units.slice(0, dp.units.length - 1);
            for (var q2 = nLo; q2 <= nHi; q2++) {
              var v = baseU + (q2 - nLo);
              if (v > 0x10FFFF) break;
              var key2 = q2.toString(16).toUpperCase();
              while (key2.length < codeBytes * 2) key2 = '0' + key2;
              put(key2, headU == null ? cpText(v) : unitsText(headU) + cpText(v));
            }
            k += 3; continue;
          }
          return { bad: '对照表 bfrange 写法读不懂' };
        }
        i = k + 1; continue;
      }
      i++;
    }
    var lk = Object.keys(lens).map(Number);
    if (!lk.length) return { bad: '对照表里没有码位区间' };
    if (lk.length > 1) return { bad: '对照表码长不齐（变长编码），不敢猜' };
    return { codeLen: lk[0], map: map, partial: partial, bad: null };
  }

  /* 一个字体的解码办法，三条路：
     ① 带 /ToUnicode 对照表（Word、浏览器打印、LibreOffice 都有）→ 查表；
     ② Type0 且编码是 Adobe 的 UniXX-UTF16/UCS2（MuPDF 直接写 Unicode 当码位）→ 码位就是字；
     ③ 都没有 → 交回「读不出」，让上层如实报数。
     blank 是「同长度的空白码位」，抹字时就写它，字节数不变所以版式不塌。 */
  async function fontDecode(L, ctx, obj) {
    var fd = obj && obj.dict ? obj.dict : obj;
    if (!fd || typeof fd.get !== 'function') return { bad: '字体字典读不出' };
    var sub = String(fd.get(L.PDFName.of('Subtype')) || '');
    var cid = sub === '/Type0';
    if (sub === '/Type3') return { bad: 'Type3 字体的字本身是一段绘图程序，读不出也删不得', cid: cid, t3: true };
    var enc = fd.get(L.PDFName.of('Encoding'));
    enc = enc instanceof L.PDFRef ? ctx.lookup(enc) : enc;
    var direct = null;
    if (cid) {
      if (enc && enc.dict) return { bad: '字体自带一张自定义编码表（CMap），看不懂', cid: cid };
      if (/UTF16|UCS2/.test(String(enc || ''))) direct = 2;
    }
    var tu = fd.get(L.PDFName.of('ToUnicode'));
    tu = tu instanceof L.PDFRef ? ctx.lookup(tu) : tu;
    if (tu && tu.contents) {
      var body = tu.contents;
      var f2 = tu.dict ? tu.dict.get(L.PDFName.of('Filter')) : null;
      if (f2) {
        var inf = await inflateZlib(body);
        if (!inf) return { bad: '对照表解压失败', cid: cid };
        body = inf;
      }
      var cm = parseToUnicode(body);
      if (cm.bad) return { bad: cm.bad, cid: cid };
      /* 空白码位优先真空格；Word 的对照表里常常只有不间断空格（U+00A0），退而求其次也要是「空白」，
         全 0 码位会读出一个 U+0000，看着像删了其实留了个怪字符 */
      var blank = null, keys = Object.keys(cm.map);
      var rank = function (v) {
        if (v === ' ') return 3;
        if (v === '\u00a0') return 2;
        return (v.length === 1 && /^\s$/.test(v)) ? 1 : 0;
      };
      for (var i = 0; i < keys.length; i++) {
        if (keys[i].length !== cm.codeLen * 2) return { bad: '对照表码长和码位区间不一致', cid: cid };
        var rk = rank(cm.map[keys[i]]);
        if (rk && (!blank || rk > blank.rk)) blank = { k: keys[i], rk: rk };
      }
      return { codeLen: cm.codeLen, map: cm.map, blank: blank ? hexToU8(blank.k) : null, partial: cm.partial, cid: cid };
    }
    if (direct) return { codeLen: 2, direct: true, blank: new Uint8Array([0, 32]), cid: cid };
    return { bad: '字体没带 /ToUnicode 对照表，机器读不出它写的是什么', cid: cid };
  }

  function canvasToJpeg(cv, quality) {
    return new Promise(function (resolve) {
      try { cv.toBlob(function (b) { resolve(b); }, 'image/jpeg', quality); }
      catch (e) { resolve(null); }
    });
  }

  /* 这图能不能安全地重压：只碰 8 位的 DeviceRGB / DeviceGray JPEG 或 Flate 位图。
     带透明蒙版、索引色、ICC、CMYK、自定义 Decode 的一律原样留着 —— 压体积不能拿观感冒险。 */
  function imageKind(L, ctx, obj) {
    if (!obj || !obj.dict || !obj.contents) return { ok: false, reason: '不是内嵌图片' };
    var d = obj.dict;
    var has = function (n) { try { return !!d.lookup(L.PDFName.of(n)); } catch (e) { return false; } };
    if (has('SMask') || has('Mask')) return { ok: false, reason: '带透明蒙版' };
    if (has('ImageMask')) return { ok: false, reason: '单色蒙版' };
    if (has('Decode')) return { ok: false, reason: '自定义反色' };
    if (pdfNum(dictGet(L, obj, 'BitsPerComponent')) !== 8) return { ok: false, reason: '不是 8 位色深' };
    var f = dictGet(L, obj, 'Filter');
    if (f instanceof L.PDFArray) {
      if (f.size() !== 1) return { ok: false, reason: '多重滤镜' };
      f = f.get(0);
    }
    var fn = f ? String(f) : '';
    var kind = /DCT/i.test(fn) ? 'jpeg' : (/Flate/i.test(fn) ? 'flate' : null);
    if (!kind) return { ok: false, reason: fn ? ('滤镜 ' + fn.replace('/', '')) : '没有滤镜的位图' };
    var cs = derefObj(L, ctx, dictGet(L, obj, 'ColorSpace'));
    var csn = cs instanceof L.PDFName ? String(cs) : '';
    if (csn !== '/DeviceRGB' && csn !== '/DeviceGray') {
      return { ok: false, reason: csn ? ('色彩空间 ' + csn.replace('/', '')) : '索引色 / ICC 色彩' };
    }
    if (kind === 'flate') {
      var dp = derefObj(L, ctx, dictGet(L, obj, 'DecodeParms'));
      if (dp instanceof L.PDFArray) dp = dp.size() === 1 ? dp.get(0) : null;
      dp = derefObj(L, ctx, dp);
      if (dp && dp.get) {
        if (pdfNum(dictGet(L, dp, 'Predictor')) > 1) return { ok: false, reason: '带行预测的位图' };
      }
    }
    return { ok: true, kind: kind, gray: csn === '/DeviceGray' };
  }

  /* 按「这张图最宽会盖住页面的哪个边」反推目标像素宽：
     图片比例比页面更宽 → 它顶到左右边，按页宽算；否则按页高算。 */
  function refWidthOf(L, obj, box) {
    var w = pdfNum(dictGet(L, obj, 'Width')), h = pdfNum(dictGet(L, obj, 'Height'));
    if (!(w > 0 && h > 0)) return box.W;
    var pw = Math.max(1, box.W), ph = Math.max(1, box.H);
    return (w / h >= pw / ph) ? pw : ph;
  }

  /* 嵌页之前把 /Annots 摘下来，嵌完再原样放回去：
     批注里的 /P 指向别页，跟着嵌页会顺带把那一整页抄进产物。
     拼版要带的批注由 copySheetAnnots 按摆位矩阵复刻，跟这个「先摘后还」互不干扰。 */
  function detachAnnots(L, doc, idx) {
    var node = doc.getPage(idx).node;
    var v = node.get(L.PDFName.of('Annots'));
    if (v == null) return { node: node, v: null };
    node.delete(L.PDFName.of('Annots'));
    return { node: node, v: v };
  }
  function restoreAnnots(st) {
    if (st && st.v != null) st.node.set(lib().PDFName.of('Annots'), st.v);
  }

  /* 把批注复刻到拼版纸上：/Rect、/QuadPoints、/InkList 这类坐标跟着同一个摆位矩阵走，
     内部链接改指「目标页所在的那张纸」；表单控件与弹窗调用方已经挑掉了。
     源页上的 /P、GoTo 已由 stripPageLinks 摘走，这里只补新页的 /P 与目标。 */
  function copySheetAnnots(L, sctx, octx, items, cell, outPage, outPages, matPointFn) {
    var copier = L.PDFObjectCopier.for(sctx, octx);
    var K = {
      Rect: L.PDFName.of('Rect'), QuadPoints: L.PDFName.of('QuadPoints'),
      InkList: L.PDFName.of('InkList'), Vertices: L.PDFName.of('Vertices'),
      L: L.PDFName.of('L'), CL: L.PDFName.of('CL'),
      P: L.PDFName.of('P'), Popup: L.PDFName.of('Popup'), IRT: L.PDFName.of('IRT'),
      Dest: L.PDFName.of('Dest'), A: L.PDFName.of('A'), Fit: L.PDFName.of('Fit')
    };
    var num = function (v) {
      v = octx.lookup(v);
      return v != null && typeof v.asNumber === 'function' ? v.asNumber() : Number(v);
    };
    var xfRect = function (cd, key) {
      var v = cd.get(key); if (v == null) return;
      var a = octx.lookup(v); if (!a || typeof a.size !== 'function' || a.size() < 4) return;
      var p1 = matPointFn(cell.mat, num(a.get(0)), num(a.get(1)));
      var p2 = matPointFn(cell.mat, num(a.get(2)), num(a.get(3)));
      cd.set(key, octx.obj([round4(Math.min(p1[0], p2[0])), round4(Math.min(p1[1], p2[1])),
        round4(Math.max(p1[0], p2[0])), round4(Math.max(p1[1], p2[1]))]));
    };
    var xfPts = function (cd, key) {
      var v = cd.get(key); if (v == null) return;
      var a = octx.lookup(v); if (!a || typeof a.size !== 'function') return;
      var out = [];
      for (var i = 0; i + 1 < a.size(); i += 2) {
        var p = matPointFn(cell.mat, num(a.get(i)), num(a.get(i + 1)));
        out.push(round4(p[0]), round4(p[1]));
      }
      cd.set(key, octx.obj(out));
    };
    var xfList = function (cd, key) {
      var v = cd.get(key); if (v == null) return;
      var a = octx.lookup(v); if (!a || typeof a.size !== 'function') return;
      var out = [];
      for (var i = 0; i < a.size(); i++) {
        var sub = octx.lookup(a.get(i)), pts = [];
        if (sub && typeof sub.size === 'function') {
          for (var j = 0; j + 1 < sub.size(); j += 2) {
            var p = matPointFn(cell.mat, num(sub.get(j)), num(sub.get(j + 1)));
            pts.push(round4(p[0]), round4(p[1]));
          }
        }
        out.push(pts.length ? octx.obj(pts) : octx.obj([]));
      }
      cd.set(key, octx.obj(out));
    };
    var moved = 0;
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var copied = copier.copy(it.ref);
      var cd = octx.lookup(copied);
      if (!cd || typeof cd.get !== 'function') continue;
      if (!(copied instanceof L.PDFRef)) {
        copied = octx.register(cd);
        cd = octx.lookup(copied);
      }
      cd.delete(K.P); cd.delete(K.Popup); cd.delete(K.IRT);
      cd.set(K.P, outPage.ref);
      xfRect(cd, K.Rect);
      xfPts(cd, K.QuadPoints);
      xfPts(cd, K.Vertices);
      xfPts(cd, K.L);
      xfList(cd, K.InkList);
      xfList(cd, K.CL);
      if (it.kind === 'link' && it.targetSheet != null) {
        cd.set(K.Dest, octx.obj([outPages[it.targetSheet].ref, K.Fit]));
        cd.delete(K.A);
      }
      var arr = outPage.node.Annots ? outPage.node.Annots() : null;
      if (!arr) { arr = octx.obj([]); outPage.node.set(L.PDFName.of('Annots'), arr); }
      arr.push(copied);
      moved++;
    }
    return moved;
  }

  /* 把源页摆进格子的整套矩阵：先把 CropBox 原点挪到 0（rm 那三步是按 0..W0 × 0..H0 推的），
     再按 /Rotate 转正，再等比缩放到格子内容尺寸，最后平移到格子里居中的位置。 */
  function nupMatrix(rot, W0, H0, k, ox, oy) {
    var rm = rot === 90 ? [0, -1, 1, 0, 0, W0]
      : rot === 180 ? [-1, 0, 0, -1, W0, H0]
        : rot === 270 ? [0, 1, -1, 0, H0, 0]
          : [1, 0, 0, 1, 0, 0];
    return matMul(matMul([1, 0, 0, 1, ox, oy], [k, 0, 0, k, 0, 0]), rm);
  }
  function nupOps(m) {
    var o = [];
    for (var i = 0; i < 6; i++) o.push(m[i].toFixed(4));
    return o.join(' ');
  }
  /* 外观流怎么摆进控件的 /Rect（PDF 32000-1 §12.5.5）：BBox 先过 /Matrix 得到外观自己的外框，
     再按 Rect 的宽高等比缩放、对齐到 Rect 左下角。四角都转一遍取包围盒——
     只转对角在负倾角 / 带斜切的外观上会算反，字会画到框外面。 */
  function appMatrix(L, sctx, apDict, rect) {
    var num = function (v) {
      v = sctx.lookup(v);
      return v != null && typeof v.asNumber === 'function' ? v.asNumber() : Number(v);
    };
    var M = [1, 0, 0, 1, 0, 0];
    var ma = apDict.get(L.PDFName.of('Matrix'));
    if (ma != null) {
      ma = sctx.lookup(ma);
      if (ma && ma.size && ma.size() >= 6) {
        M = [];
        for (var i = 0; i < 6; i++) M.push(num(ma.get(i)));
      }
    }
    var bx0 = 0, by0 = 0, bx1 = 0, by1 = 0;
    var bb = apDict.get(L.PDFName.of('BBox'));
    bb = bb != null ? sctx.lookup(bb) : null;
    if (bb && bb.size && bb.size() >= 4) {
      bx0 = num(bb.get(0)); by0 = num(bb.get(1)); bx1 = num(bb.get(2)); by1 = num(bb.get(3));
    }
    var q1 = matPoint(M, bx0, by0), q2 = matPoint(M, bx1, by0);
    var q3 = matPoint(M, bx1, by1), q4 = matPoint(M, bx0, by1);
    var tx0 = Math.min(q1[0], q2[0], q3[0], q4[0]), tx1 = Math.max(q1[0], q2[0], q3[0], q4[0]);
    var ty0 = Math.min(q1[1], q2[1], q3[1], q4[1]), ty1 = Math.max(q1[1], q2[1], q3[1], q4[1]);
    var sx = (rect[2] - rect[0]) / Math.max(1e-6, tx1 - tx0);
    var sy = (rect[3] - rect[1]) / Math.max(1e-6, ty1 - ty0);
    return matMul([sx, 0, 0, sy, rect[0] - tx0 * sx, rect[1] - ty0 * sy], M);
  }
  /* 一个控件该画哪一条外观：/AP /N 若是「状态字典」（勾选 / 单选），按 /AS 取那条，
     没有 /AS 就取第一条；返回外观流本身、它所在字典与 /Rect，读不出就返回 null。
     拼图压平与「表单压平」共用这一份判定，免得两处对同一个控件挑出不同的一条。 */
  function pickWidgetAp(L, ctx, d) {
    var apX = d.get(L.PDFName.of('AP'));
    var apD = apX != null ? ctx.lookup(apX) : null;
    var apN = apD && apD.get ? apD.get(L.PDFName.of('N')) : null;
    var apNd = apN != null ? ctx.lookup(apN) : null;
    if (apNd && apNd.get && apNd.get(L.PDFName.of('Subtype')) == null) {
      /* /N 是一组状态（勾选 / 单选）：只有 /Subtype 是 /Form 的才是外观流本体 */
      var asX = d.get(L.PDFName.of('AS'));
      var asN = asX != null ? ctx.lookup(asX) : null;
      var pickN = asN ? apNd.get(asN) : null;
      if (pickN == null) { var stK = apNd.keys(); if (stK.length) pickN = apNd.get(stK[0]); }
      apN = pickN;
      apNd = pickN != null ? ctx.lookup(pickN) : null;
    }
    if (apN == null || !apNd || apNd.contents === undefined) return null;
    var rX = d.get(L.PDFName.of('Rect')), rD = rX != null ? ctx.lookup(rX) : null;
    if (!rD || !rD.size || rD.size() < 4) return null;
    var rQuad = [];
    for (var i = 0; i < 4; i++) {
      var rv = ctx.lookup(rD.get(i));
      rQuad.push(rv != null && typeof rv.asNumber === 'function' ? rv.asNumber() : Number(rv));
    }
    if (!(rQuad[2] > rQuad[0] && rQuad[3] > rQuad[1])) return null;
    return { ap: apN, apDict: apNd.dict || apNd, rect: rQuad };
  }

  /* 字段名：沿 /Parent 往上找第一个带 /T 的节点，读不出来就空串 */
  function widgetFieldName(L, ctx, d) {
    var cur = d, guard = 0;
    while (cur && guard++ < 12) {
      var t = formText(L, dictGet(L, cur, 'T'));
      if (t) return t;
      var par = cur.get(L.PDFName.of('Parent'));
      cur = par != null ? ctx.lookup(par) : null;
    }
    return '';
  }

  /* 控件属于哪个字段类型：沿 /Parent 往上找 /FT（§12.7.4.1：可继承） */
  function widgetFieldType(L, ctx, d) {
    var cur = d, guard = 0;
    while (cur && guard++ < 12) {
      var ftRaw = cur.get(L.PDFName.of('FT'));
      if (ftRaw != null) return String(ctx.lookup(ftRaw) || '').replace(/^\//, '');
      var par = cur.get(L.PDFName.of('Parent'));
      cur = par != null ? ctx.lookup(par) : null;
    }
    return '';
  }

  /* 报数与写进内容流都按 4 位小数：MuPDF 反查拿同一个数对，才不会差在第 5 位上说不清 */
  function round4(v) { return Math.round(Number(v) * 1e4) / 1e4; }

  function makeCanvas(w, h) {
    if (typeof document === 'undefined') return null;
    var cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    return cv;
  }

  /* 把一张图重画并压成 JPEG；宽缩到 targetW。画不出来 / 解不开返回 null。 */
  async function reencodeImage(L, stream, kind, gray, targetW, quality) {
    var iw = Math.round(pdfNum(dictGet(L, stream, 'Width')));
    var ih = Math.round(pdfNum(dictGet(L, stream, 'Height')));
    if (!(iw > 0 && ih > 0)) return null;
    var tw = Math.max(1, Math.min(iw, Math.round(targetW || iw)));
    var th = Math.max(1, Math.round(ih * tw / iw));
    var MAXPX = 32e6;   // 单张画布上限，别让超大扫描件把内存吃光
    if (tw * th > MAXPX) {
      var k = Math.sqrt(MAXPX / (tw * th));
      tw = Math.max(1, Math.floor(tw * k)); th = Math.max(1, Math.floor(th * k));
    }
    var cv = makeCanvas(tw, th);
    if (!cv) return null;
    var g = cv.getContext('2d', { alpha: false });
    g.fillStyle = '#fff'; g.fillRect(0, 0, tw, th);
    g.imageSmoothingEnabled = true;
    try { g.imageSmoothingQuality = 'high'; } catch (e) { /* 老内核没有这个属性 */ }

    if (kind === 'jpeg') {
      var blob = new Blob([stream.contents], { type: 'image/jpeg' });
      var bmp = null;
      try {
        bmp = await createImageBitmap(blob, { resizeWidth: tw, resizeHeight: th, resizeQuality: 'high' });
      } catch (e) {
        try { bmp = await createImageBitmap(blob); } catch (e2) { bmp = null; }
      }
      if (!bmp) { cv.width = 0; return null; }
      g.drawImage(bmp, 0, 0, tw, th);
      if (bmp.close) bmp.close();
    } else {
      if (iw * ih > 20e6) { cv.width = 0; return null; }
      var raw = await inflateZlib(stream.contents);
      if (!raw) { cv.width = 0; return null; }
      var need = iw * ih * (gray ? 1 : 3);
      if (raw.length < need) { cv.width = 0; return null; }
      var scv = makeCanvas(iw, ih);
      var sg = scv.getContext('2d');
      var id = sg.createImageData(iw, ih);
      var px = id.data;
      if (gray) {
        for (var a = 0, b = 0; a < need; a++, b += 4) {
          var v = raw[a]; px[b] = v; px[b + 1] = v; px[b + 2] = v; px[b + 3] = 255;
        }
      } else {
        for (var c = 0, q = 0; c < need; c += 3, q += 4) {
          px[q] = raw[c]; px[q + 1] = raw[c + 1]; px[q + 2] = raw[c + 2]; px[q + 3] = 255;
        }
      }
      sg.putImageData(id, 0, 0);
      g.drawImage(scv, 0, 0, tw, th);
      scv.width = 0; scv.height = 0;
    }

    var out = await canvasToJpeg(cv, quality);
    cv.width = 0; cv.height = 0;
    if (!out) return null;
    return { data: new Uint8Array(await out.arrayBuffer()), width: tw, height: th };
  }

  function stampLine(name, pageNo) { return name + ' 第 ' + pageNo + ' 页'; }

  /* 两页要放在同一块像素网格上，先算「画哪块纸、放大多少倍」。
     尺寸一样就整页画；尺寸不同只画两块可视区的交集，旋转不同不给画（朝向不同没法逐像素对）。
     比对与差异图共用这一份几何，避免「比的是 A、画的是 B」。 */
  function paintGeometry(pgA, pgB, PX_W) {
    var vpA0 = pgA.getViewport({ scale: 1 }), vpB0 = pgB.getViewport({ scale: 1 });
    if (Math.abs(vpA0.width - vpB0.width) < 0.01 && Math.abs(vpA0.height - vpB0.height) < 0.01) {
      return { equal: true, vw: vpA0.width, vh: vpA0.height };
    }
    if (pgA.rotate !== pgB.rotate) return { why: '两侧旋转角度不同' };
    var va = pgA.view, vb = pgB.view;
    var ix0 = Math.max(va[0], vb[0]), iy0 = Math.max(va[1], vb[1]);
    var ix1 = Math.min(va[2], vb[2]), iy1 = Math.min(va[3], vb[3]);
    if (ix1 - ix0 < 8 || iy1 - iy0 < 8) return { why: '两侧可视区没有重叠' };
    var ca2 = [[ix0, iy0], [ix0, iy1], [ix1, iy0], [ix1, iy1]];
    var boxA = null, boxB = null, k2;
    for (k2 = 0; k2 < 4; k2++) {
      var qa = vpA0.convertToViewportPoint(ca2[k2][0], ca2[k2][1]);
      var qb = vpB0.convertToViewportPoint(ca2[k2][0], ca2[k2][1]);
      boxA = boxA || { x0: qa[0], y0: qa[1], x1: qa[0], y1: qa[1] };
      boxB = boxB || { x0: qb[0], y0: qb[1], x1: qb[0], y1: qb[1] };
      boxA.x0 = Math.min(boxA.x0, qa[0]); boxA.x1 = Math.max(boxA.x1, qa[0]);
      boxA.y0 = Math.min(boxA.y0, qa[1]); boxA.y1 = Math.max(boxA.y1, qa[1]);
      boxB.x0 = Math.min(boxB.x0, qb[0]); boxB.x1 = Math.max(boxB.x1, qb[0]);
      boxB.y0 = Math.min(boxB.y0, qb[1]); boxB.y1 = Math.max(boxB.y1, qb[1]);
    }
    var ow = Math.min(boxA.x1 - boxA.x0, boxB.x1 - boxB.x0);
    var oh = Math.min(boxA.y1 - boxA.y0, boxB.y1 - boxB.y0);
    if (ow < 8 || oh < 8) return { why: '两侧可视区没有重叠' };
    var scale = PX_W / ow;
    if (oh * scale > 4 * PX_W) scale = (4 * PX_W) / oh;
    return {
      equal: false, overlap: true, scale: scale,
      rectA: { x: boxA.x0, y: boxA.y0, w: ow, h: oh },
      rectB: { x: boxB.x0, y: boxB.y0, w: ow, h: oh }
    };
  }

  /* 文件名来自文件本身，可能带 ..\ / 控制字符 / Windows 保留名；落盘前统一收成安全名 */
  function safeFileName(s) {
    s = String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim();
    s = s.replace(/^\.+/, '').replace(/[. ]+$/, '');
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s)) s = '_' + s;
    if (!s) s = '附件';
    if (s.length > 120) {
      var dot = s.lastIndexOf('.');
      if (dot > 0 && s.length - dot <= 12) s = s.slice(0, 120 - (s.length - dot)) + s.slice(dot);
      else s = s.slice(0, 120);
    }
    return s;
  }

  /* 三处附件出处扫一遍，既给「列清单」用，也给「按名字删」用。
     entries 里保留了出处句柄（名字树节点与配对下标、/AF 数组与下标、批注对象），
     删的时候能顺着原路把入口摘掉，而不是只把文件流藏起来。 */
  function scanAttachmentEntries(L, ctx, doc) {
    var namesDict = derefObj(L, ctx, dictGet(L, doc.catalog, 'Names'));
    var treeRoot = namesDict && typeof namesDict.get === 'function'
      ? derefObj(L, ctx, namesDict.get(L.PDFName.of('EmbeddedFiles'))) : null;
    var entries = [], seenNodes = new WeakSet();
    function walk(node, depth) {
      node = derefObj(L, ctx, node);
      if (!node || typeof node.get !== 'function' || depth > 8) return;
      if (seenNodes.has(node)) return;
      seenNodes.add(node);
      var pairArr = derefObj(L, ctx, node.get(L.PDFName.of('Names')));
      var items = arrItems(pairArr);
      for (var i = 0; i + 1 < items.length; i += 2) {
        entries.push({
          key: formText(L, items[i]) || String(items[i] == null ? '' : items[i]),
          spec: derefObj(L, ctx, items[i + 1]),
          src: 'names',
          keyRaw: items[i], specRaw: items[i + 1],
          pairArr: pairArr, pairIndex: i
        });
      }
      var kids = arrItems(derefObj(L, ctx, node.get(L.PDFName.of('Kids'))));
      for (var j = 0; j < kids.length; j++) walk(kids[j], depth + 1);
    }
    if (treeRoot) walk(treeRoot, 0);

    function addAfs(owner, src) {
      var afArr = derefObj(L, ctx, dictGet(L, owner, 'AF'));
      var arr = arrItems(afArr);
      for (var i = 0; i < arr.length; i++) {
        entries.push({
          key: '', spec: derefObj(L, ctx, arr[i]), src: src,
          specRaw: arr[i], afOwner: owner, afArr: afArr, afIndex: i
        });
      }
    }
    addAfs(doc.catalog, 'af');
    var pages = doc.getPages();
    for (var p = 0; p < pages.length; p++) {
      addAfs(pages[p].node, 'af');
      var annotsArr = derefObj(L, ctx, dictGet(L, pages[p].node, 'Annots'));
      var annots = arrItems(annotsArr);
      for (var n = 0; n < annots.length; n++) {
        var an = derefObj(L, ctx, annots[n]);
        if (!an || typeof an.get !== 'function') continue;
        var fsSpec = derefObj(L, ctx, dictGet(L, an, 'FS'));
        if (fsSpec && typeof fsSpec.get === 'function') {
          entries.push({
            key: '', spec: fsSpec, src: 'annot',
            annot: an, annotRaw: annots[n], pageNode: pages[p].node,
            annotsArr: annotsArr, annotIndex: n
          });
        }
        addAfs(an, 'annot');
      }
    }
    return { entries: entries, namesDict: namesDict, treeRoot: treeRoot };
  }

  /* OCR 要知道原始 GID 和字宽；PDF 里直接把同一个 GID 用作两字节 CID。 */
  function textLayerTTF(data) {
    var ver = b32(data, 0), count = b16(data, 4), tabs = Object.create(null);
    var bad = 'fontBytes 不是有效的 TrueType 字体，请提供带 glyf 轮廓和 Unicode cmap 的单个 TTF 文件';
    if ((ver !== 0x00010000 && ver !== 0x74727565) || 12 + count * 16 > data.length) throw new Error(bad);
    for (var i = 0; i < count; i++) {
      var p = 12 + i * 16, off = b32(data, p + 8), len = b32(data, p + 12);
      if (off < 12 + count * 16 || off > data.length || len > data.length - off) throw new Error(bad);
      tabs[asciiSlice(data, p, p + 4)] = { off: off, len: len };
    }
    var need = { head: 54, maxp: 6, hhea: 36, hmtx: 4, cmap: 4, loca: 2, glyf: 0 };
    Object.keys(need).forEach(function (tag) {
      if (!tabs[tag] || tabs[tag].len < need[tag]) throw new Error(bad);
    });
    var head = tabs.head.off, hhea = tabs.hhea.off, cmap = tabs.cmap.off, end = cmap + tabs.cmap.len;
    var em = b16(data, head + 18), glyphs = b16(data, tabs.maxp.off + 4), metrics = b16(data, hhea + 34);
    var locaFormat = b16(data, head + 50), locaSize = locaFormat === 0 ? 2 : 4;
    if (b32(data, head + 12) !== 0x5f0f3cf5 || em < 16 || em > 16384 || !metrics || metrics > glyphs || locaFormat > 1 ||
        tabs.hmtx.len < metrics * 4 + (glyphs - metrics) * 2 || tabs.loca.len < (glyphs + 1) * locaSize ||
        cmap + 4 + b16(data, cmap + 2) * 8 > end) throw new Error(bad);
    var maps = [];
    for (var r = cmap + 4; r < cmap + 4 + b16(data, cmap + 2) * 8; r += 8) {
      var platform = b16(data, r), encoding = b16(data, r + 2), at = cmap + b32(data, r + 4);
      if (!(platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10))) || at + 4 > end) continue;
      var format = b16(data, at);
      if (format === 4 && at + 16 <= end) {
        var n = b16(data, at + 6) / 2, limit = at + b16(data, at + 2);
        if (Number.isInteger(n) && n > 0 && at + 16 + n * 8 <= limit && limit <= end) {
          maps.push({ format: 4, at: at + 14, n: n, limit: limit });
        }
      } else if (format === 12 && at + 16 <= end) {
        var groups = b32(data, at + 12), limit12 = at + b32(data, at + 4);
        if (groups && at + 16 + groups * 12 <= limit12 && limit12 <= end) {
          maps.push({ format: 12, at: at + 16, n: groups });
        }
      }
    }
    if (!maps.length) throw new Error(bad);
    maps.sort(function (a, b) { return b.format - a.format; });
    function gid(cp) {
      for (var m = 0; m < maps.length; m++) {
        var t = maps[m], lo = 0, hi = t.n - 1, g = 0;
        if (t.format === 4 && cp > 0xffff) continue;
        while (lo <= hi) {
          var j = (lo + hi) >>> 1, pos = t.at + (t.format === 12 ? j * 12 : j * 2);
          var start = t.format === 12 ? b32(data, pos) : b16(data, pos + t.n * 2 + 2);
          var stop = t.format === 12 ? b32(data, pos + 4) : b16(data, pos);
          if (cp < start) hi = j - 1;
          else if (cp > stop) lo = j + 1;
          else {
            if (t.format === 12) g = b32(data, pos + 8) + cp - start;
            else {
              var delta = b16(data, pos + t.n * 4 + 2), slot = pos + t.n * 6 + 2;
              var offset = b16(data, slot), address = slot + offset + (cp - start) * 2;
              if (!offset) g = (cp + delta) & 0xffff;
              else if (address + 2 <= t.limit && (g = b16(data, address))) g = (g + delta) & 0xffff;
            }
            break;
          }
        }
        if (g > 0 && g < glyphs) return g;
      }
      return 0;
    }
    function signedMetric(p) {
      var v = b16(data, p);
      return Math.round((v < 32768 ? v : v - 65536) * 1000 / em);
    }
    // 报告可用调用方的名称；PDF 字体名取字体自身的 PostScript 名称。
    var name = 'TrueType', names = tabs.name;
    if (names && names.len >= 6) {
      var startNames = names.off + b16(data, names.off + 4), endNames = names.off + names.len;
      var records = b16(data, names.off + 2);
      for (var k = 0; k < records && names.off + 6 + (k + 1) * 12 <= endNames; k++) {
        var rec = names.off + 6 + k * 12;
        if (b16(data, rec + 6) !== 6) continue;
        var a = startNames + b16(data, rec + 10), b = a + b16(data, rec + 8);
        if (b > endNames) continue;
        var ps = b16(data, rec) === 1 ? asciiSlice(data, a, b) : u16be(data.subarray(a, b));
        if (/^[!-~]+$/.test(ps)) { name = ps; break; }
      }
    }
    return {
      name: name, glyphs: glyphs, gid: gid,
      width: function (g) { return Math.round(b16(data, tabs.hmtx.off + Math.min(g, metrics - 1) * 4) * 1000 / em); },
      bbox: [signedMetric(head + 36), signedMetric(head + 38), signedMetric(head + 40), signedMetric(head + 42)],
      ascent: signedMetric(hhea + 4), descent: signedMetric(hhea + 6)
    };
  }

  function textLayerHex(n) { return ('000' + n.toString(16).toUpperCase()).slice(-4); }
  function textLayerUTF16(text) {
    var hex = '';
    for (var i = 0; i < text.length; i++) hex += textLayerHex(text.charCodeAt(i));
    return hex;
  }

  function embedTextLayerFont(L, ctx, font, data, unicode) {
    var name = L.PDFName.of('PTText+' + font.name);
    var cmap = [
      '/CIDInit /ProcSet findresource begin', '12 dict begin', 'begincmap',
      '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
      '/CMapName /PTTextUnicode def', '/CMapType 2 def',
      '1 begincodespacerange', '<0000> <FFFF>', 'endcodespacerange'
    ];
    var gids = Object.keys(unicode).map(Number).sort(function (a, b) { return a - b; });
    var widths = [], run, prior = -2;
    for (var i = 0; i < gids.length; i++) {
      var gid = gids[i];
      if (gid !== prior + 1) { run = []; widths.push(gid, run); }
      run.push(font.width(gid));
      prior = gid;
      // 每块最多 100 个映射，补充平面字符写成一对 UTF-16 代理项。
      if (i % 100 === 0) cmap.push(Math.min(100, gids.length - i) + ' beginbfchar');
      cmap.push('<' + textLayerHex(gid) + '> <' + textLayerUTF16(unicode[gid]) + '>');
      if (i % 100 === 99 || i + 1 === gids.length) cmap.push('endbfchar');
    }
    cmap.push('endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end');
    var file = ctx.register(ctx.flateStream(data, { Length1: data.length }));
    var descriptor = ctx.register(ctx.obj({
      Type: 'FontDescriptor', FontName: name, Flags: 4, FontBBox: font.bbox,
      ItalicAngle: 0, Ascent: font.ascent, Descent: font.descent, StemV: 80, FontFile2: file
    }));
    var cid = ctx.register(ctx.obj({
      Type: 'Font', Subtype: 'CIDFontType2', BaseFont: name,
      CIDSystemInfo: { Registry: L.PDFString.of('Adobe'), Ordering: L.PDFString.of('Identity'), Supplement: 0 },
      FontDescriptor: descriptor, DW: 1000, W: widths, CIDToGIDMap: 'Identity'
    }));
    return ctx.register(ctx.obj({
      Type: 'Font', Subtype: 'Type0', BaseFont: name, Encoding: 'Identity-H',
      DescendantFonts: [cid], ToUnicode: ctx.register(ctx.stream(cmap.join('\n') + '\n'))
    }));
  }

  function textLayerContents(L, ctx, node) {
    var ref = node.get(L.PDFName.of('Contents')), contents = ctx.lookup(ref), list = [];
    if (contents instanceof L.PDFArray) {
      for (var i = 0; i < contents.size(); i++) list.push(contents.get(i));
    } else if (contents instanceof L.PDFStream) list.push(ref);
    return list;
  }

  /* 读原页末尾的 CTM，才能在只允许追加流时处理未在 q/Q 内的 cm。
     纯 pdf-lib 环境也在这里查找文字操作，Form 内的坐标系独立，只检查它有没有字。 */
  function inspectTextLayerPage(L, ctx, streams, resources, detectText) {
    var state = { ctm: [1, 0, 0, 1, 0, 0], text: false }, forms = new Set();
    function walk(refs, res, top) {
      var stack = [], operands = [];
      for (var i = 0; i < refs.length; i++) {
        var stream = ctx.lookup(refs[i]);
        if (!(stream instanceof L.PDFRawStream)) throw new Error('内容流无法读取');
        var data = L.decodePDFRawStream(stream).decode(), lex = lexContent(data);
        if (lex.bad) throw new Error(lex.bad);
        for (var j = 0; j < lex.toks.length; j++) {
          var token = lex.toks[j];
          if (token.t !== 'op' || /^(true|false|null)$/.test(token.v)) { operands.push(token); continue; }
          if (top && token.v === 'q') stack.push(state.ctm);
          else if (top && token.v === 'Q' && stack.length) state.ctm = stack.pop();
          else if (top && token.v === 'cm' && operands.length === 6) {
            var matrix = operands.map(function (t) { return Number(asciiSlice(data, t.a, t.b)); });
            if (matrix.every(isNum)) state.ctm = matMul(state.ctm, matrix);
          } else if (detectText && !state.text && /^(Tj|TJ|'|")$/.test(token.v)) {
            state.text = operands.some(function (t) {
              if (t.t !== 'str') return false;
              var raw = operandBytes(data, t.a, t.b);
              return raw && raw.some(function (b) { return b !== 0 && !WS_B[b]; });
            });
          } else if (detectText && !state.text && token.v === 'Do' && operands.length && res) {
            var arg = operands[operands.length - 1];
            var xobjects = res.lookupMaybe(L.PDFName.of('XObject'), L.PDFDict);
            var formRef = arg.t === 'name' && xobjects && xobjects.get(L.PDFName.of(arg.v));
            var form = formRef && ctx.lookup(formRef);
            if (form instanceof L.PDFRawStream && String(form.dict.get(L.PDFName.of('Subtype'))) === '/Form' && !forms.has(form)) {
              forms.add(form);
              walk([formRef], form.dict.lookupMaybe(L.PDFName.of('Resources'), L.PDFDict) || res, false);
            }
          }
          operands = [];
          if (!top && state.text) return;
        }
        // 流边界不会重置图形状态；操作数的字节范围只在当前流有效。
        operands = [];
      }
    }
    walk(streams, resources, true);
    return state;
  }

  PT.pdf = {
    async load(bytes, opts) {
      var L = lib();
      return L.PDFDocument.load(bytesToU8(bytes), {
        ignoreEncryption: true,
        updateMetadata: false,
        throwOnInvalidObject: false
      });
    },

    async count(bytes) {
      var d = await this.load(bytes);
      return d.getPageCount();
    },

    /* ---------- 内嵌附件（A10）：列出清单 / 解出内容 ----------
       附件挂在 catalog 的 /Names → /EmbeddedFiles 名字树里（/Names 键值对或 /Kids 子节点），
       FileSpec 用 /UF（老文件只有 /F）给文件名，/EF 指到真正的内容流。
       只认 FlateDecode（含只叠一层的数组写法）；LZW / ASCII85 / 加密流一律不猜，
       如实报「解不出」并写出滤镜名。默认只读：这份文件的字节一个都不改。 */
    async attachments(bytes, opts) {
      opts = opts || {};
      var L = lib();
      var doc = await this.load(bytes, opts);
      var ctx = doc.context;
      if (ctx.trailerInfo && ctx.trailerInfo.Encrypt && ctx.lookup(ctx.trailerInfo.Encrypt)) {
        throw new Error('这份 PDF 还带着口令，先解锁再看附件');
      }
      var MAX = opts.maxBytes || 64 * 1024 * 1024;

      function nameStr(v) {
        if (v == null) return '';
        return String(v).replace(/^\//, '').replace(/#([0-9a-fA-F]{2})/g, function (_m, h) {
          return String.fromCharCode(parseInt(h, 16));
        });
      }
      /* 文件名来自文件本身，可能带 ..\ / 控制字符 / Windows 保留名；落盘前统一收成安全名 */
      function safeName(s) { return safeFileName(s); }
      var used = {};
      function uniqueName(raw) {
        var base = safeName(raw), s = base, n = 2;
        while (used[s.toLowerCase()]) {
          var dot = base.lastIndexOf('.');
          s = (dot > 0 && base.length - dot <= 12)
            ? base.slice(0, dot) + ' (' + n + ')' + base.slice(dot) : base + ' (' + n + ')';
          n++;
        }
        used[s.toLowerCase()] = 1;
        return s;
      }

      /* 附件不只挂在名字树：PDF 2.0 / PDF-A-3 还用 /AF 把文件关联到目录或某一页，
         页面批注（/FileAttachment 之类）自己带 /FS。三处都走，同一个文件只列一条。 */
      var entries = scanAttachmentEntries(L, ctx, doc).entries;

      function srcName(src) {
        return src === 'af' ? '/AF 关联' : src === 'annot' ? '页面批注' : '名字树';
      }
      var files = [];
      for (var e = 0; e < entries.length; e++) {
        var spec = entries[e].spec;
        var src = entries[e].src || 'names';
        if (!spec || typeof spec.get !== 'function') {
          var badName = entries[e].key || ('附件' + (files.length + 1));
          files.push({
            name: badName, safe: uniqueName(badName), alias: [], alsoFrom: [], source: src, desc: '', mime: '',
            size: 0, ok: false, filter: '', why: srcName(src) + '里这一条指不到文件说明（对象坏了）', bytes: null
          });
          continue;
        }
        var rawName = formText(L, dictGet(L, spec, 'UF')) || formText(L, dictGet(L, spec, 'F'));
        var ef = derefObj(L, ctx, dictGet(L, spec, 'EF'));
        var stm = null;
        if (ef && typeof ef.get === 'function') {
          var alts = ['UF', 'F', 'DOS', 'Mac', 'Source'];
          for (var a = 0; a < alts.length && !stm; a++) {
            var cand = derefObj(L, ctx, ef.get(L.PDFName.of(alts[a])));
            if (cand instanceof L.PDFStream) stm = cand;
          }
        }
        /* 同一个文件被两个名字 / 两个出处指向：只列一条，另一个名字记成别名，不重复导 */
        var dupOf = null;
        for (var d2 = 0; d2 < files.length; d2++) {
          if (files[d2]._spec === spec || (stm && files[d2]._stm === stm)) { dupOf = files[d2]; break; }
        }
        if (dupOf) {
          var aliasName = rawName || entries[e].key;
          if (aliasName && aliasName !== dupOf.name && dupOf.alias.indexOf(aliasName) < 0) dupOf.alias.push(aliasName);
          if (dupOf.source !== src && dupOf.alsoFrom.indexOf(src) < 0) dupOf.alsoFrom.push(src);
          continue;
        }

        var rec = {
          name: rawName || entries[e].key || ('附件' + (files.length + 1)),
          safe: '', alias: [], alsoFrom: [],
          source: src,
          desc: formText(L, dictGet(L, spec, 'Desc')),
          mime: nameStr(dictGet(L, spec, 'Subtype')),
          size: 0, ok: false, filter: '', why: '', bytes: null, _spec: spec, _stm: stm
        };
        rec.safe = uniqueName(rec.name);

        if (!stm) {
          rec.why = '没有 /EF 数据流（附件可能只是链接，或文件结构坏了）';
          files.push(rec);
          continue;
        }
        var raw = stm.contents ? stm.contents : new Uint8Array(0);
        var filt = derefObj(L, ctx, dictGet(L, stm, 'Filter'));
        var chain = [];
        if (filt instanceof L.PDFArray) {
          for (var fi = 0; fi < filt.size(); fi++) chain.push(nameStr(derefObj(L, ctx, filt.get(fi))));
        } else if (filt) chain.push(nameStr(filt));
        rec.filter = chain.join('+');
        var prm = derefObj(L, ctx, dictGet(L, stm, 'Params'));
        var declared = prm ? pdfNum(derefObj(L, ctx, dictGet(L, prm, 'Size'))) : 0;

        if (opts.listOnly) {
          rec.ok = null;
          rec.size = declared || raw.length;
          files.push(rec);
          continue;
        }
        if (chain.length > 1) {
          rec.why = '叠了 ' + chain.join('+') + ' 多层滤镜，这轮不猜';
          rec.size = declared || raw.length;
          files.push(rec);
          continue;
        }
        if (chain.length === 1 && chain[0] !== 'FlateDecode') {
          rec.why = '滤镜是 ' + (chain[0] || '未知') + '，这轮只解 FlateDecode';
          rec.size = declared || raw.length;
          files.push(rec);
          continue;
        }
        if (declared > MAX) {
          rec.why = '自称解开后 ' + declared + ' 字节，超过 ' + MAX + ' 上限，这次不展开';
          rec.size = declared;
          files.push(rec);
          continue;
        }
        if (raw.length > MAX) {
          rec.why = '数据流本身 ' + raw.length + ' 字节，超过 ' + MAX + ' 上限，这次不展开';
          rec.size = raw.length;
          files.push(rec);
          continue;
        }
        var body = chain.length ? await inflateZlib(raw) : new Uint8Array(raw);
        if (!body) {
          rec.why = 'Flate 解压失败（数据可能坏了）';
          rec.size = declared || raw.length;
          files.push(rec);
          continue;
        }
        if (body.length > MAX) {
          rec.why = '解出来 ' + body.length + ' 字节，超过 ' + MAX + ' 上限，这次不展开';
          rec.size = body.length;
          files.push(rec);
          continue;
        }
        rec.ok = true;
        rec.size = body.length;
        rec.bytes = body;
        files.push(rec);
      }

      var readable = 0, sources = { names: 0, af: 0, annot: 0 };
      for (var q = 0; q < files.length; q++) {
        delete files[q]._spec;
        delete files[q]._stm;
        sources[files[q].source] = (sources[files[q].source] || 0) + 1;
        if (files[q].ok === true) readable++;
      }
      return {
        count: files.length,
        readable: opts.listOnly ? null : readable,
        listOnly: !!opts.listOnly,
        sources: sources,
        files: files
      };
    },

    /* ---------- 内嵌附件（A10 另一半）：按名字删掉 ----------
       三处出处一起断：名字树里的配对、/AF 数组里的元素、批注的 /FS。
       断完从 Root 重新走一遍可达性，把没人引用的 FileSpec / EF 流 / 批注对象真正 delete ——
       pdf-lib 保存时会把孤立对象写回去，只摘入口的话字节根本没少，隐私清洗等于没做。
       产物再解一遍做自检：删掉的名字不许再出现，留下的名字与大小不许变，页数不许变。 */
    async attachmentsRemove(bytes, opts) {
      opts = opts || {};
      var L = lib();
      var doc = await this.load(bytes, opts);
      var ctx = doc.context;
      if (ctx.trailerInfo && ctx.trailerInfo.Encrypt && ctx.lookup(ctx.trailerInfo.Encrypt)) {
        throw new Error('这份 PDF 还带着口令，先解锁再删附件');
      }
      var wants = opts.names == null ? [] : (Array.isArray(opts.names) ? opts.names : [opts.names]);
      wants = wants.map(function (s) { return String(s == null ? '' : s).trim(); })
        .filter(function (s) { return !!s; });
      var removeAll = !!opts.all;
      if (!removeAll && !wants.length) throw new Error('要删哪个附件？给名字，或者选「全部删除」');

      function rawNameOf(spec) {
        return formText(L, dictGet(L, spec, 'UF')) || formText(L, dictGet(L, spec, 'F'));
      }
      function efStreamOf(spec) {
        var ef = derefObj(L, ctx, dictGet(L, spec, 'EF'));
        if (!ef || typeof ef.get !== 'function') return null;
        var alts = ['UF', 'F', 'DOS', 'Mac', 'Source'];
        for (var a = 0; a < alts.length; a++) {
          var cand = derefObj(L, ctx, ef.get(L.PDFName.of(alts[a])));
          if (cand instanceof L.PDFStream) return cand;
        }
        return null;
      }
      function streamSize(stm) {
        if (!stm) return 0;
        var prm = derefObj(L, ctx, dictGet(L, stm, 'Params'));
        var declared = prm ? pdfNum(derefObj(L, ctx, dictGet(L, prm, 'Size'))) : 0;
        var raw = stm.contents ? stm.contents : new Uint8Array(0);
        return declared || raw.length;
      }

      var scanned = scanAttachmentEntries(L, ctx, doc);
      var entries = scanned.entries;
      var treeRoot = scanned.treeRoot;

      /* 同一个 FileSpec（或同一个 EF 流）只算「一个附件」，别名与多出处合并 */
      var groups = [];
      for (var e = 0; e < entries.length; e++) {
        var en = entries[e], spec = en.spec, g = null;
        if (spec && typeof spec.get === 'function') {
          var stm0 = efStreamOf(spec);
          for (var gi = 0; gi < groups.length; gi++) {
            if (groups[gi].spec === spec || (stm0 && groups[gi].stm === stm0)) { g = groups[gi]; break; }
          }
          if (!g) {
            g = {
              spec: spec, stm: stm0, specRef: (en.specRaw instanceof L.PDFRef) ? en.specRaw : null,
              entries: [], names: [], labels: [], sources: [],
              display: rawNameOf(spec) || en.key || ('附件' + (groups.length + 1)),
              size: streamSize(stm0), broken: false
            };
            groups.push(g);
          }
        } else {
          g = {
            spec: null, stm: null, specRef: null, entries: [], names: [], labels: [], sources: [],
            display: en.key || ('附件' + (groups.length + 1)), size: 0, broken: true
          };
          groups.push(g);
        }
        g.entries.push(en);
        if (g.sources.indexOf(en.src) < 0) g.sources.push(en.src);
        var labels = [];
        if (spec && typeof spec.get === 'function') labels.push(rawNameOf(spec));
        if (en.key) labels.push(en.key);
        for (var li = 0; li < labels.length; li++) {
          var nm = String(labels[li] || '').trim();
          if (!nm) continue;
          if (g.labels.indexOf(nm) < 0) g.labels.push(nm);
          var cand = [nm, safeFileName(nm)];
          var cut = Math.max(nm.lastIndexOf('/'), nm.lastIndexOf('\\'));
          if (cut >= 0 && cut + 1 < nm.length) cand.push(nm.slice(cut + 1));
          for (var ci = 0; ci < cand.length; ci++) {
            var low = cand[ci].toLowerCase();
            if (g.names.indexOf(low) < 0) g.names.push(low);
          }
        }
      }

      var matched = [], notFound = [];
      if (removeAll) matched = groups.slice();
      else {
        for (var w = 0; w < wants.length; w++) {
          var q = wants[w].toLowerCase(), any = false;
          for (var gq = 0; gq < groups.length; gq++) {
            if (groups[gq].names.indexOf(q) >= 0) {
              any = true;
              if (matched.indexOf(groups[gq]) < 0) matched.push(groups[gq]);
            }
          }
          if (!any) notFound.push(wants[w]);
        }
      }

      function removedRow(g) {
        var alias = [];
        for (var i = 0; i < g.labels.length; i++) if (g.labels[i] !== g.display) alias.push(g.labels[i]);
        return { name: g.display, size: g.size, sources: g.sources.slice(), alias: alias };
      }
      function keptRow(g) {
        return { name: g.display, size: g.size, sources: g.sources.slice() };
      }

      if (!matched.length) {
        var kept0 = [];
        for (var k0 = 0; k0 < groups.length; k0++) kept0.push(keptRow(groups[k0]));
        return {
          total: groups.length, removed: [], removedCount: 0, kept: kept0, notFound: notFound,
          dryRun: !!opts.dryRun, bytes: null, pages: doc.getPageCount(),
          purged: 0, stranded: [], check: null,
          inputBytes: bytesToU8(bytes).length, outputBytes: null, delta: null,
          notes: notFound.length ? ['名字没对上任何附件，一个字节都没改'] : ['这份文件没有内嵌附件']
        };
      }

      var doomedEntries = [];
      for (var m = 0; m < matched.length; m++) {
        for (var me = 0; me < matched[m].entries.length; me++) doomedEntries.push(matched[m].entries[me]);
      }
      var doomedSet = new Set();
      for (var ds = 0; ds < doomedEntries.length; ds++) doomedSet.add(doomedEntries[ds]);

      /* --- 1. 名字树：把活下来的配对按原顺序摊平成单层根节点 --- */
      var namesKept = 0;
      for (var ne = 0; ne < entries.length; ne++) {
        if (entries[ne].src === 'names' && !doomedSet.has(entries[ne])) namesKept++;
      }
      var treeTouched = false;
      for (var te = 0; te < doomedEntries.length; te++) if (doomedEntries[te].src === 'names') { treeTouched = true; break; }
      if (treeTouched) {
        if (namesKept) {
          var pairs = [];
          for (var nk = 0; nk < entries.length; nk++) {
            var kep = entries[nk];
            if (kep.src !== 'names' || doomedSet.has(kep)) continue;
            pairs.push(kep.keyRaw, kep.specRaw);
          }
          treeRoot.set(L.PDFName.of('Names'), ctx.obj(pairs));
          treeRoot.delete(L.PDFName.of('Kids'));
          treeRoot.delete(L.PDFName.of('Limits'));
        } else {
          var nd = scanned.namesDict;
          if (nd && typeof nd.delete === 'function') {
            nd.delete(L.PDFName.of('EmbeddedFiles'));
            if (typeof nd.keys === 'function' && nd.keys().length === 0) {
              doc.catalog.delete(L.PDFName.of('Names'));
            }
          }
        }
      }

      /* --- 2. /AF 数组：按数组分组、倒序摘，空了就把键也去掉 --- */
      var afPlans = [];
      for (var ae = 0; ae < doomedEntries.length; ae++) {
        var aen = doomedEntries[ae];
        if (!aen.afArr) continue;
        var plan = null;
        for (var ap = 0; ap < afPlans.length; ap++) if (afPlans[ap].arr === aen.afArr) { plan = afPlans[ap]; break; }
        if (!plan) { plan = { owner: aen.afOwner, arr: aen.afArr, idx: [] }; afPlans.push(plan); }
        if (plan.idx.indexOf(aen.afIndex) < 0) plan.idx.push(aen.afIndex);
      }
      for (var api = 0; api < afPlans.length; api++) {
        var apl = afPlans[api];
        apl.idx.sort(function (a, b) { return b - a; });
        for (var ai = 0; ai < apl.idx.length; ai++) {
          try { apl.arr.remove(apl.idx[ai]); } catch (e) { /* 下标越界就跳过，自检会报 */ }
        }
        if (apl.arr.size() === 0 && apl.owner && typeof apl.owner.delete === 'function') {
          try { apl.owner.delete(L.PDFName.of('AF')); } catch (e) {}
        }
      }

      /* --- 3. 批注 /FS：FileAttachment 整条批注摘掉（没有文件的回形针没意义），
             别的批注只删 /FS，批注本身和正文留着 --- */
      var annotPlans = [];
      for (var ane = 0; ane < doomedEntries.length; ane++) {
        var aen2 = doomedEntries[ane];
        if (aen2.src !== 'annot' || !aen2.annot) continue;
        if (formText(L, dictGet(L, aen2.annot, 'Subtype')) === 'FileAttachment') {
          var ap2 = null;
          for (var aj = 0; aj < annotPlans.length; aj++) if (annotPlans[aj].arr === aen2.annotsArr) { ap2 = annotPlans[aj]; break; }
          if (!ap2) { ap2 = { pageNode: aen2.pageNode, arr: aen2.annotsArr, idx: [] }; annotPlans.push(ap2); }
          if (ap2.idx.indexOf(aen2.annotIndex) < 0) ap2.idx.push(aen2.annotIndex);
        } else {
          try { aen2.annot.delete(L.PDFName.of('FS')); } catch (e) {}
        }
      }
      for (var anp = 0; anp < annotPlans.length; anp++) {
        var apl2 = annotPlans[anp];
        apl2.idx.sort(function (a, b) { return b - a; });
        for (var ani = 0; ani < apl2.idx.length; ani++) {
          try { apl2.arr.remove(apl2.idx[ani]); } catch (e) {}
        }
        if (apl2.arr.size() === 0 && apl2.pageNode) {
          try { apl2.pageNode.delete(L.PDFName.of('Annots')); } catch (e) {}
        }
      }

      /* --- 4. 从 Root 重走可达性；不可达的间接对象全部 delete，字节才真的少 --- */
      PT.checkCancel();
      var live = {};
      function markLive(v, depth) {
        if (!v || depth > 64) return;
        if (v instanceof L.PDFRef) {
          var tag = refTag(v);
          if (live[tag]) return;
          live[tag] = true;
          var obj = null;
          try { obj = ctx.lookup(v); } catch (e) { obj = null; }
          if (obj) markLive(obj, depth + 1);
          return;
        }
        if (v instanceof L.PDFArray) {
          for (var i = 0; i < v.size(); i++) markLive(v.get(i), depth + 1);
          return;
        }
        var dict = (v instanceof L.PDFDict) ? v : (v && v.dict instanceof L.PDFDict ? v.dict : null);
        if (dict && typeof dict.keys === 'function') {
          var ks = dict.keys();
          for (var j = 0; j < ks.length; j++) markLive(dict.get(ks[j]), depth + 1);
        }
      }
      if (ctx.trailerInfo && ctx.trailerInfo.Root) markLive(ctx.trailerInfo.Root, 0);
      else markLive(doc.catalog, 0);
      if (ctx.trailerInfo) {
        markLive(ctx.trailerInfo.Info, 0);
        markLive(ctx.trailerInfo.Encrypt, 0);
      }
      var all = ctx.enumerateIndirectObjects();
      var doomedRefs = [];
      for (var oi = 0; oi < all.length; oi++) {
        var oref = all[oi][0];
        if (ctx.trailerInfo && oref === ctx.trailerInfo.Encrypt) continue;
        if (!live[refTag(oref)]) doomedRefs.push(oref);
      }
      var purged = 0;
      for (var di = 0; di < doomedRefs.length; di++) {
        try { ctx.delete(doomedRefs[di]); purged++; } catch (e) {}
      }
      var stranded = [];
      for (var sg = 0; sg < matched.length; sg++) {
        if (matched[sg].specRef && live[refTag(matched[sg].specRef)]) stranded.push(matched[sg].display);
      }

      var pageCount = doc.getPageCount();
      var inputLen = bytesToU8(bytes).length;
      var outBytes = null, check = null, outputLen = null;
      if (!opts.dryRun) {
        outBytes = await doc.save({ useObjectStreams: true });
        outputLen = outBytes.length;
        var afterDoc = await this.load(outBytes);
        var afterList = await this.attachments(outBytes, { listOnly: true });
        var problems = [];
        if (afterDoc.getPageCount() !== pageCount) {
          problems.push('页数从 ' + pageCount + ' 变成了 ' + afterDoc.getPageCount());
        }
        var keptRows = [], afterRows = [];
        for (var kg = 0; kg < groups.length; kg++) {
          if (matched.indexOf(groups[kg]) < 0) keptRows.push(groups[kg].display + '\u0000' + groups[kg].size);
        }
        for (var af2 = 0; af2 < afterList.files.length; af2++) {
          var of = afterList.files[af2];
          afterRows.push((of.name || of.safe) + '\u0000' + of.size);
        }
        keptRows.sort(); afterRows.sort();
        if (keptRows.join('\n') !== afterRows.join('\n')) {
          problems.push('留下的附件对不上：预期 ' + keptRows.length + ' 个，产物里 ' + afterRows.length + ' 个');
        }
        for (var mg = 0; mg < matched.length; mg++) {
          for (var mf = 0; mf < afterList.files.length; mf++) {
            var afn = String(afterList.files[mf].name || '').toLowerCase();
            var afs = String(afterList.files[mf].safe || '').toLowerCase();
            if (matched[mg].names.indexOf(afn) >= 0 || (afs && matched[mg].names.indexOf(afs) >= 0)) {
              problems.push('删掉的名字「' + afterList.files[mf].name + '」还在产物里');
              break;
            }
          }
        }
        check = {
          ok: problems.length === 0, pages: afterDoc.getPageCount(),
          kept: afterRows.length, problems: problems
        };
      } else {
        /* 干跑也不落盘，但把字节在内存里生成一次，好如实报产物体积 */
        var preview = await doc.save({ useObjectStreams: true });
        outputLen = preview.length;
      }

      var removedRows = [], keptRowsOut = [];
      for (var rg = 0; rg < matched.length; rg++) removedRows.push(removedRow(matched[rg]));
      for (var rg2 = 0; rg2 < groups.length; rg2++) {
        if (matched.indexOf(groups[rg2]) < 0) keptRowsOut.push(keptRow(groups[rg2]));
      }
      var notes = [];
      if (stranded.length) {
        notes.push('这些名字的入口已摘掉，但文件对象还被别处引用，字节仍留在文件里：' + stranded.join('、'));
      }
      if (opts.dryRun) notes.push('干跑：只算会删哪些、会回收多少个对象，没写文件');
      return {
        total: groups.length,
        removed: removedRows, removedCount: removedRows.length,
        kept: keptRowsOut, notFound: notFound,
        dryRun: !!opts.dryRun,
        bytes: outBytes,
        pages: pageCount,
        purged: purged, stranded: stranded, check: check,
        inputBytes: inputLen, outputBytes: outputLen,
        delta: outputLen != null ? inputLen - outputLen : null,
        notes: notes
      };
    },

    /* 表单压平：把控件的 /AP 外观按 §12.5.5 画进它所在的页面（只追加一条内容流，原件一条流都不碰），
       再把 /Widget 批注从 /Annots 摘掉、/AcroForm 整个删掉——纸面与原来一模一样，但值不能再改，
       也不再依赖阅读器按 NeedAppearances 重绘。
       有五件事会让「压平」变成假象，一律当场拒绝而不是硬做：
         ① 加密件（先解锁）；② XFA 动态表单（外观不等于数据）；③ 签名字段（压平会让签名失效）；
         ④ NeedAppearances=true（现成外观可能是旧值，照抄就是把旧值印实了）；
         ⑤ 有没有外观流的控件（画不出来就会丢值）。
       拒绝时把原因与条数说全，让人知道下一步该做什么。 */
    async flattenForm(bytes, opts) {
      opts = opts || {};
      var L = lib();
      var doc = await this.load(bytes, opts);
      var ctx = doc.context;
      if (ctx.trailerInfo && ctx.trailerInfo.Encrypt && ctx.lookup(ctx.trailerInfo.Encrypt)) {
        throw new Error('这份 PDF 还带着口令，先解锁再压平表单');
      }
      var info = readForm(L, ctx, doc);
      var pageNodes = doc.getPages();
      var totalPages = pageNodes.length;

      /* 逐页扫控件：记下「这条批注在第几页的第几项」与该画哪条外观 */
      var plan = [], noAp = [], sig = 0, byFt = {};
      var annotsOf = [];
      for (var p = 0; p < totalPages; p++) {
        var arr0 = pageNodes[p].node.Annots ? pageNodes[p].node.Annots() : null;
        annotsOf.push(arr0);
        if (!arr0 || !arr0.size()) continue;
        for (var i = 0; i < arr0.size(); i++) {
          var ref = arr0.get(i), d = ctx.lookup(ref);
          if (!d || !d.get) continue;
          if (String(ctx.lookup(d.get(L.PDFName.of('Subtype'))) || '') !== '/Widget') continue;
          var ft = widgetFieldType(L, ctx, d);
          if (ft === 'Sig') { sig++; continue; }
          var wap = pickWidgetAp(L, ctx, d);
          if (!wap) { noAp.push({ page: p + 1, name: widgetFieldName(L, ctx, d) || '（名字读不出）' }); continue; }
          byFt[ft || '?'] = (byFt[ft || '?'] || 0) + 1;
          plan.push({ page: p, idx: i, annotRef: ref, ap: wap.ap, apDict: wap.apDict, rect: wap.rect, ft: ft, name: widgetFieldName(L, ctx, d) });
        }
      }

      var refuse = [];
      if (info.xfa) refuse.push('这份带 XFA 动态表单副本：压平只会留下静态外观，动态表单数据会丢');
      if (sig) refuse.push('有 ' + sig + ' 个签名字段：压平会让签名失效');
      if (info.sigFlags) refuse.push('这份声明了签名（/SigFlags=' + info.sigFlags + '）：压平可能让已有签名失效');
      if (info.needAppearances === true) refuse.push('这份要求阅读器重画外观（NeedAppearances=true），现成外观流可能是旧值——在阅读器里打开、保存一次再来，或先撤掉这个标记');
      if (noAp.length) {
        var names = noAp.slice(0, 3).map(function (x) { return '第 ' + x.page + ' 页「' + x.name + '」'; }).join('、');
        refuse.push('有 ' + noAp.length + ' 个控件没有可用的外观流（' + names + (noAp.length > 3 ? ' 等' : '') + '）：画不出来就会把值丢掉');
      }
      if (refuse.length) throw new Error('这次没压平：' + refuse.join('；'));
      if (!plan.length) {
        return {
          total: 0, pages: totalPages, widgets: 0, drawn: 0, perPage: [], byFt: {},
          dryRun: !!opts.dryRun, bytes: null, purged: 0, check: null,
          inputBytes: bytesToU8(bytes).length, outputBytes: null, delta: null,
          notes: [info.acro ? '这份有 AcroForm，但一个控件也没有，没什么可压平的' : '这份没有表单字段']
        };
      }

      var perPage = [];
      var purged = 0;
      var outBytes = null, outputLen = null, check = null;
      if (!opts.dryRun) {
        /* 1. 逐页追加一条内容流：q Rect re W n q <外观矩阵> cm /PTflat Do Q Q
              裁到 /Rect 是因为外观的宽高比不一定等于控件框，不裁会溢到框外 */
        for (var p2 = 0; p2 < totalPages; p2++) {
          PT.checkCancel();
          var items = plan.filter(function (x) { return x.page === p2; });
          if (!items.length) continue;
          var page = pageNodes[p2];
          var ops = [];
          for (var k = 0; k < items.length; k++) {
            var it = items[k];
            var apRef = it.ap instanceof L.PDFRef ? it.ap : ctx.register(it.ap);
            var nm = String(page.node.newXObject('PTflat', apRef));
            var m = appMatrix(L, ctx, it.apDict, it.rect);
            ops.push('q', round4(it.rect[0]) + ' ' + round4(it.rect[1]) + ' ' +
              round4(it.rect[2] - it.rect[0]) + ' ' + round4(it.rect[3] - it.rect[1]) + ' re W n',
              'q', nupOps(m) + ' cm', nm + ' Do', 'Q', 'Q');
          }
          var sref = ctx.register(ctx.stream(ops.join('\n')));
          page.node.normalizedEntries().Contents.push(sref);
          perPage.push({ page: p2 + 1, n: items.length });
        }

        /* 2. 摘批注：按页分组、下标倒序 remove，数组空了把 /Annots 键也去掉 */
        for (var p3 = 0; p3 < totalPages; p3++) {
          var raw = annotsOf[p3];
          if (!raw || !raw.size()) continue;
          var drop = plan.filter(function (x) { return x.page === p3; })
            .map(function (x) { return x.idx; })
            .sort(function (a, b) { return b - a; });
          for (var di = 0; di < drop.length; di++) {
            try { raw.remove(drop[di]); } catch (e) { /* 下标越界就跳过，自查会报 */ }
          }
          if (raw.size() === 0) {
            try { pageNodes[p3].node.delete(L.PDFName.of('Annots')); } catch (e) {}
          }
        }

        /* 3. 删 AcroForm（与 /SigFlags）：字段树从此没人引用 */
        try { doc.catalog.delete(L.PDFName.of('AcroForm')); } catch (e) {}
        try { doc.catalog.delete(L.PDFName.of('SigFlags')); } catch (e) {}

        /* 4. 从 Root 重走可达性，把没人引用的字段 / 旧外观对象删掉，字节才真的少 */
        var live = {};
        function markLive(v, depth) {
          if (!v || depth > 64) return;
          if (v instanceof L.PDFRef) {
            var tag = refTag(v);
            if (live[tag]) return;
            live[tag] = true;
            var obj = null;
            try { obj = ctx.lookup(v); } catch (e) { obj = null; }
            if (obj) markLive(obj, depth + 1);
            return;
          }
          if (v instanceof L.PDFArray) {
            for (var ai = 0; ai < v.size(); ai++) markLive(v.get(ai), depth + 1);
            return;
          }
          var dict = (v instanceof L.PDFDict) ? v : (v && v.dict instanceof L.PDFDict ? v.dict : null);
          if (dict && typeof dict.keys === 'function') {
            var ks = dict.keys();
            for (var ki = 0; ki < ks.length; ki++) markLive(dict.get(ks[ki]), depth + 1);
          }
        }
        if (ctx.trailerInfo && ctx.trailerInfo.Root) markLive(ctx.trailerInfo.Root, 0);
        else markLive(doc.catalog, 0);
        if (ctx.trailerInfo) {
          markLive(ctx.trailerInfo.Info, 0);
          markLive(ctx.trailerInfo.Encrypt, 0);
        }
        var allObjs = ctx.enumerateIndirectObjects();
        var doomed = [];
        for (var oi = 0; oi < allObjs.length; oi++) {
          var oref = allObjs[oi][0];
          if (ctx.trailerInfo && oref === ctx.trailerInfo.Encrypt) continue;
          if (!live[refTag(oref)]) doomed.push(oref);
        }
        for (var dd = 0; dd < doomed.length; dd++) {
          try { ctx.delete(doomed[dd]); purged++; } catch (e) {}
        }

        /* 5. 落盘 + 结构自查：页数不变、AcroForm 没了、控件一条不剩 */
        outBytes = await doc.save({ useObjectStreams: true });
        outputLen = outBytes.length;
        var after = await this.load(outBytes);
        var actx = after.context;
        var problems = [];
        if (after.getPageCount() !== totalPages) problems.push('页数从 ' + totalPages + ' 变成了 ' + after.getPageCount());
        var aroot = actx.trailerInfo && actx.trailerInfo.Root ? actx.lookup(actx.trailerInfo.Root) : null;
        if (aroot && dictGet(L, aroot, 'AcroForm') != null) problems.push('产物里的 /AcroForm 没删掉');
        var left = 0;
        var apages = after.getPages();
        for (var ap2 = 0; ap2 < apages.length; ap2++) {
          var aarr = apages[ap2].node.Annots ? apages[ap2].node.Annots() : null;
          if (!aarr || !aarr.size()) continue;
          for (var an2 = 0; an2 < aarr.size(); an2++) {
            var ad = actx.lookup(aarr.get(an2));
            if (ad && ad.get && String(actx.lookup(ad.get(L.PDFName.of('Subtype'))) || '') === '/Widget') left++;
          }
        }
        if (left) problems.push('产物里还剩 ' + left + ' 个控件没摘掉');
        check = { ok: problems.length === 0, pages: after.getPageCount(), widgetsLeft: left,
          acroForm: !!(aroot && dictGet(L, aroot, 'AcroForm') != null), problems: problems };
      } else {
        var preview = await doc.save({ useObjectStreams: true });
        outputLen = preview.length;
      }

      var inLen = bytesToU8(bytes).length;
      var notes = [];
      if (opts.dryRun) notes.push('干跑：只算会压平几个控件、会删什么，没写文件');
      return {
        total: plan.length, pages: totalPages, widgets: plan.length, drawn: opts.dryRun ? 0 : plan.length,
        perPage: perPage, byFt: byFt,
        sig: sig, noAp: noAp.length,
        dryRun: !!opts.dryRun,
        bytes: outBytes, purged: purged, check: check,
        inputBytes: inLen, outputBytes: outputLen,
        delta: outputLen != null ? inLen - outputLen : null,
        notes: notes
      };
    },

    /* 核心原语：按 0 基页索引列表 + 可选旋转，产出一个新 PDF；
       specs 里允许 {blank:[宽,高]} 表示插一张白纸 */
    async buildFrom(srcDoc, specs, opts) {
      opts = opts || {};
      var L = lib();
      var out = await L.PDFDocument.create({ updateMetadata: false });
      copyMeta(L, srcDoc, out);
      var indices = [], slots = [], srcIdxBySlot = [];
      for (var i = 0; i < specs.length; i++) {
        var sp = specs[i];
        if (sp == null || sp.blank) { slots.push(-1); srcIdxBySlot.push(null); continue; }
        var idx0 = typeof sp === 'number' ? sp : sp.page;
        indices.push(idx0);
        slots.push(indices.length - 1);
        srcIdxBySlot.push(idx0);
      }
      // 先摘掉指向别页的引用再复制：否则链接目标页会被整页拖进产物
      var uniq = [], uniqStash = [];
      for (var u = 0; u < srcIdxBySlot.length; u++) {
        if (srcIdxBySlot[u] != null && uniq.indexOf(srcIdxBySlot[u]) < 0) uniq.push(srcIdxBySlot[u]);
      }
      for (var q = 0; q < uniq.length; q++) uniqStash.push(stripPageLinks(L, srcDoc, uniq[q]));
      var copied;
      try {
        copied = indices.length ? await out.copyPages(srcDoc, indices) : [];
      } finally {
        for (var z = 0; z < uniq.length; z++) restorePageLinks(L, srcDoc, uniqStash[z]);
      }
      var outPages = [], srcToOut = {};
      // copyPages 已带上原页面 /Rotate，只有用户指定旋转时才覆盖
      for (var j = 0; j < specs.length; j++) {
        var s = specs[j];
        if (s == null || s.blank) {
          var dim = s && s.blank ? (Array.isArray(s.blank) ? s.blank : [s.blank.width || 595.28, s.blank.height || 841.79]) : [595.28, 841.79];
          outPages.push(out.addPage(dim));
          continue;
        }
        var pg = copied[slots[j]];
        if (s.rotate != null) pg.setRotation(L.degrees(((s.rotate % 360) + 360) % 360));
        outPages.push(out.addPage(pg));
        if (srcToOut[srcIdxBySlot[j]] == null) srcToOut[srcIdxBySlot[j]] = outPages[j];
      }
      if (opts.structure !== false) {
        var resolveDest = makeDestLookup(L, srcDoc);
        var stats = { annots: 0, links: 0, linksOut: 0, fields: 0 };
        var fieldCtx = { fields: [], names: {}, groups: {} };
        for (var w = 0; w < specs.length; w++) {
          if (srcIdxBySlot[w] == null) continue;
          var si = uniq.indexOf(srcIdxBySlot[w]);
          fixCopiedPage(L, out, srcDoc, outPages[w], uniqStash[si], srcToOut, resolveDest, stats, fieldCtx);
        }
        attachAcroForm(L, out, srcDoc, fieldCtx.fields, stats);
        var labels = labelSeries(srcDoc, L, srcIdxBySlot);
        if (labels && writePageLabels(out, labels)) stats.labels = 1;
        out.ptStats = stats;
      }
      return out;
    },

    /* 给一个已经建好的 PDFDocument 逐页盖章：texts[i] 空/null 跳过该页。
       opts = {pos:'bl'|'br'|'tl'|'tr', size(pt), margin(pt)} */
    stampPages: stampPages,

    /* 逐页裁剪：crops[i] = {l,t,r,b}（显示方向的页边留白，pt）或 null。只写 CropBox */
    cropPages: cropPages,

    /* 拆分：chunks = [{pages:[1基], label, title}] */
    async split(bytes, chunks, opts) {
      opts = opts || {};
      var L = lib();
      var src = await this.load(bytes, opts);
      var tree = opts.keepOutline === false ? null : tryReadOutline(L, src);
      var res = [];
      for (var i = 0; i < chunks.length; i++) {
        PT.checkCancel();
        var ch = chunks[i];
        var specs = ch.pages.map(function (p) {
          var o = { page: p - 1 };
          if (opts.rotate != null) o.rotate = (src.getPage(p - 1).getRotation().angle + opts.rotate) % 360;
          return o;
        });
        var outDoc = await this.buildFrom(src, specs);
        if (opts.crop) await cropPages(outDoc, ch.pages.map(function () { return opts.crop; }));
        if (opts.stamp && opts.stamp.name) {
          await stampPages(outDoc, ch.pages.map(function (p) { return stampLine(opts.stamp.name, p); }), opts.stamp);
        }
        if (tree && tree.length) {
          try { writeOutline(L, outDoc, translateTree(tree, indexMapOf(specs))); } catch (e) { /* 书签重建失败不影响正文 */ }
        }
        var data = await outDoc.save({ useObjectStreams: opts.useObjectStreams !== false });
        res.push({
          pages: ch.pages, label: ch.label, title: ch.title,
          start: ch.pages[0], end: ch.pages[ch.pages.length - 1],
          stats: outDoc.ptStats || null,
          data: data
        });
        if (opts.onProgress) opts.onProgress(i + 1, chunks.length);
        if (i % 8 === 7) await new Promise(function (r) { setTimeout(r, 0); });
      }
      return res;
    },

    /* 只读书签树：按阅读顺序展开成 [{title, level, page(1 基, -1 = 没有落点), url, parent}]。
       命令行「按书签拆」靠它算分段；一个字节都不写。 */
    async outlineList(bytes, opts) {
      opts = opts || {};
      var L = lib();
      var doc = await this.load(bytes, opts);
      var tree = tryReadOutline(L, doc);
      var items = [];
      (function walk(list, level, parent) {
        for (var i = 0; i < list.length; i++) {
          var n = list[i];
          items.push({
            title: n.title || '', level: level,
            page: n.page >= 0 ? n.page + 1 : -1,
            url: n.url || '', parent: parent
          });
          if (n.children && n.children.length) walk(n.children, level + 1, n.title || '');
        }
      })(tree, 1, '');
      return { count: items.length, items: items, pages: doc.getPageCount() };
    },

    async rearrange(bytes, order, opts) {
      opts = opts || {};
      var L = lib();
      var src = await this.load(bytes, opts);
      var tree = opts.keepOutline === false ? null : tryReadOutline(L, src);
      var specs = order.map(function (o) {
        if (o && o.blank) return { blank: Array.isArray(o.blank) ? o.blank : [595.28, 841.79] };
        return { page: typeof o === 'number' ? o : o.page, rotate: (o && o.rotate != null) ? o.rotate : null };
      });
      var out = await this.buildFrom(src, specs);
      var crops = order.map(function (o) { return (o && o.crop) || null; });
      await cropPages(out, crops);
      if (opts.stamp && opts.stamp.name) {
        await stampPages(out, specs.map(function (s) {
          return (s && s.blank) ? null : stampLine(opts.stamp.name, s.page + 1);
        }), opts.stamp);
      }
      if (tree && tree.length) {
        try { writeOutline(L, out, translateTree(tree, indexMapOf(specs))); } catch (e) {}
      }
      return { data: await out.save({ useObjectStreams: true }), stats: out.ptStats || null };
    },

    /* ---------- N 合 1（拼图）：每页原封不动嵌成一张 Form XObject，按 /Rotate 转正、等比缩进格子。
       正文一个字节不改；可移动批注与内部链接按格子矩阵复刻（annots:false 可关），表单控件不搬。
       opts = {rows, cols, order:'row'|'col', sheet:'source'|'a4'|...|[宽,高], orient:'p'|'l',
               margin, gap, border, pages:[1 基]|'all', booklet, uniform, annots, outline, pageNum,
               dryRun, verify} ---------- */
    async nUp(bytes, opts) {
      opts = opts || {};
      var L = lib();
      var rows = Math.round(Number(opts.rows));
      if (!isNum(rows) || rows < 1) rows = 2;
      var cols = Math.round(Number(opts.cols));
      if (!isNum(cols) || cols < 1) cols = 1;
      var order = opts.order === 'col' ? 'col' : 'row';
      var bk = !!opts.booklet;
      /* 骑马钉只有一个折缝：折下去以后「一页」必须正好是一格，所以纸上一行两格是唯一的摆法
         （一行四格折出来是「一格半」，两行两格要折两道、就不是骑马钉了）——直接钉死，不猜用户想要哪种折法 */
      if (bk) { rows = 1; cols = 2; order = 'row'; }
      /* 行列各 12 是这一版的上限（最多 144 格）：界面与命令行本来就只放 1–12 进来，
         以前这里把越界的数默默夹回 12、再按「每纸最多 48 格」拒掉 7×7 ~ 12×12，
         等于界面上填得进去、引擎却不认。现在越界当场报，48 格那条旧上限撤掉——
         实测 49 格（A3）31 ms、144 格（Tabloid，144 张各不相同的页）518 ms，
         自查的张数 / 表单数 / 逐格摆位全部对得上，没有理由再拦。 */
      if (rows > 12 || cols > 12) {
        throw new Error('一张纸最多 12 行 × 12 列（现在是 ' + rows + ' 行 × ' + cols + ' 列）');
      }
      var per = rows * cols;
      var margin = Number(opts.margin);
      if (!isNum(margin)) margin = 12;
      margin = Math.max(0, Math.min(300, margin));
      var gap = Number(opts.gap);
      if (!isNum(gap)) gap = 12;
      gap = Math.max(0, Math.min(400, gap));
      var border = !!opts.border;
      var uniK = !!opts.uniform;
      var numOn = !!opts.pageNum;

      var doc = await this.load(bytes, opts);
      var dctx = doc.context;
      if (dctx.trailerInfo && dctx.trailerInfo.Encrypt && dctx.lookup(dctx.trailerInfo.Encrypt)) {
        throw new Error('这份 PDF 还带着口令，先解锁再拼图');
      }
      var src = doc.getPages(), total = src.length;
      if (!total) throw new Error('这份 PDF 一页都没有');
      var input = bytesToU8(bytes);

      var pick = [];
      if (opts.pages && opts.pages !== 'all' && opts.pages.length) {
        for (var q = 0; q < opts.pages.length; q++) {
          var pn = Math.round(Number(opts.pages[q]));
          if (!(pn >= 1 && pn <= total)) throw new Error('第 ' + opts.pages[q] + ' 页不在这份 PDF 里（一共 ' + total + ' 页）');
          pick.push(pn);
        }
      } else {
        for (var fz = 0; fz < total; fz++) pick.push(fz + 1);
      }

      /* 这一页屏幕上看到多大 = 没转的 CropBox 宽高，按 /Rotate 换轴 */
      var geomOf = function (page) {
        var rot = (((page.getRotation().angle || 0) % 360) + 360) % 360;
        var m = visibleWH(page);
        return { rot: rot, m: m, Dw: (rot % 180) ? m.H : m.W, Dh: (rot % 180) ? m.W : m.H };
      };

      /* 纸多大：'source' = 跟要拼的第一页屏幕上一样大；也认 A3/A4/A5/B4/Letter/Legal/Tabloid；或直接给 [宽,高]（磅） */
      var SHEET = { a3: [841.89, 1190.55], a4: [595.28, 841.89], a5: [419.53, 595.28],
        b4: [708.66, 1000.63], letter: [612, 792], legal: [612, 1008], tabloid: [792, 1224] };
      var SW, SH, sheetName;
      if (Array.isArray(opts.sheet)) {
        SW = Number(opts.sheet[0]); SH = Number(opts.sheet[1]); sheetName = 'custom';
        if (!isNum(SW) || !isNum(SH) || SW < 8 || SH < 8) throw new Error('纸的宽高（磅）得是 8 以上的数');
      } else {
        var sk = opts.sheet ? String(opts.sheet).toLowerCase() : 'source';
        if (SHEET[sk]) { SW = SHEET[sk][0]; SH = SHEET[sk][1]; sheetName = sk; }
        else if (sk === 'source' || sk === 'auto') { var g0 = geomOf(src[pick[0] - 1]); SW = g0.Dw; SH = g0.Dh; sheetName = 'source';
          /* 小册子没点明纸型：默认把原件横过来当纸，折完的「一页」才与原件同比例（边距格距照旧） */
          if (bk && opts.orient == null) { var tb = SW; SW = SH; SH = tb; } }
        else throw new Error('不认识的纸型：' + opts.sheet + '（可选 A3 / A4 / A5 / B4 / Letter / Legal / Tabloid，或者跟原件一样大）');
      }
      if (opts.orient === 'l' || opts.orient === 'landscape') { var tsw = SW; SW = SH; SH = tsw; }
      var cellW = (SW - margin * 2 - gap * (cols - 1)) / cols;
      var cellH = (SH - margin * 2 - gap * (rows - 1)) / rows;
      if (cellW < 4 || cellH < 4) {
        throw new Error(Math.round(SW) + '×' + Math.round(SH) + ' 磅的纸摆不下 ' + rows + ' 行 × ' + cols + ' 列：' +
          '每个格子只剩 ' + Math.round(Math.max(0, cellW)) + '×' + Math.round(Math.max(0, cellH)) +
          ' 磅，把边距或格距调小些，或者换张大纸');
      }

      /* 先把版式全算出来（干跑也算到这里）：每格摆哪、缩多少、矩阵长什么样 */
      var mkCell = function (pno, rw, cl, slot, fk) {
        var g = geomOf(src[pno - 1]);
        var cx = margin + cl * (cellW + gap);
        var cy = SH - margin - rw * (cellH + gap) - cellH;
        var kk = Math.min(cellW / g.Dw, cellH / g.Dh);
        if (fk > 0 && fk < kk) kk = fk;
        var dw = g.Dw * kk, dh = g.Dh * kk;
        var ox = cx + (cellW - dw) / 2, oy = cy + (cellH - dh) / 2;
        return { slot: slot, page: pno, src: pno - 1, row: rw, col: cl, rot: g.rot,
          cell: [cx, cy, cellW, cellH], box: [ox, oy, dw, dh], k: kk,
          /* 表单里那一段正文仍按「页面自己那一套用户空间」画，裁切框就得照 CropBox 原样写；
             把 CropBox 原点搬回 (0,0) 这件事放进摆位矩阵里做，别塞进表单的 /Matrix——
             一旦 BBox 用 0 起点、Matrix 再平移，裁切框到底按哪套坐标算就说不清了，
             框外的内容会从边缝里漏出来（第 3 页那种原点不在 (0,0) 的页最容易撞）。 */
          mat: matMul(nupMatrix(g.rot, g.m.W, g.m.H, kk, ox, oy), [1, 0, 0, 1, -g.m.x0, -g.m.y0]),
          crop: [g.m.x0, g.m.y0, g.m.W, g.m.H] };
      };

      /* 小册子：先把挑的页按「折完以后的页位」排成一条序列，凑不满 2×per 的尾巴补白位（记 0）。
         产物第 f+1 页 = 一张纸的一个面，这一面的两格摆页位「末位 − f」与「第 f+1 位」：
         长边翻转打正反两面时左右不换栏，所以同一栏的正反两面就是折完后的一个单子
         （右栏 = 第 1、2 页，左栏 = 最末两页），整沓从外往里读正好是 1..N。 */
      var seq = pick.slice(), blanks = 0;
      if (bk) { while (seq.length % (2 * per)) { seq.push(0); blanks++; } }
      var sheets = [];
      if (bk) {
        for (var bf = 0; bf < seq.length / per; bf++) {
          var bcells = [];
          if (seq[seq.length - 1 - bf]) bcells.push(mkCell(seq[seq.length - 1 - bf], 0, 0, bf * per));
          if (seq[bf]) bcells.push(mkCell(seq[bf], 0, 1, bf * per + 1));
          sheets.push({ cells: bcells });
        }
      } else {
        for (var i0 = 0; i0 < pick.length; i0 += per) {
          var cells = [];
          for (var c = 0; c < per && i0 + c < pick.length; c++) {
            var rw = order === 'col' ? (c % rows) : Math.floor(c / cols);
            var cl = order === 'col' ? Math.floor(c / rows) : (c % cols);
            cells.push(mkCell(pick[i0 + c], rw, cl, i0 + c));
          }
          sheets.push({ cells: cells });
        }
      }

      /* 「整张纸统一缩放」：同一张纸上混着 A4 与收据时，全部按这张纸里最小的那个倍率缩——
         宁可这一张留白多一些，也不出现同一张纸上一块 0.47、一块 2.33 的参差。
         每张纸各算各的（不跨纸取全局最小，否则一张小页能把整份拼版的字都拖成蚂蚁）；
         补白格不参与，它本来就不画。网格里各个 k 都小于等于本格自己的上限，所以统一后一定摆得下。 */
      if (uniK) {
        for (var us = 0; us < sheets.length; us++) {
          var ucs = sheets[us].cells, uk = Infinity;
          for (var uc = 0; uc < ucs.length; uc++) if (ucs[uc].k < uk) uk = ucs[uc].k;
          if (uk < Infinity) {
            sheets[us].cells = ucs.map(function (x) { return mkCell(x.page, x.row, x.col, x.slot, uk); });
          }
        }
      }

      var all = [], uniq = [];
      for (var si = 0; si < sheets.length; si++) {
        for (var ci = 0; ci < sheets[si].cells.length; ci++) {
          var cc = sheets[si].cells[ci];
          cc.sheet = si + 1;
          all.push(cc);
          if (uniq.indexOf(cc.src) < 0) uniq.push(cc.src);
        }
      }

      /* 每格印原页码（可选，默认不开）：小字写在格子底部居中，只往纸上加一组 BT..ET，
         源页正文、摆位矩阵与批注一条都不碰；格子太小（宽 < 20 / 高 < 12 磅）就不写并计数——
         宁可少印一个数，也不让字跑出格子把「格外纯白」这条承诺弄脏。 */
      var numDraw = 0, numSkip = 0;
      if (numOn) {
        for (var npi = 0; npi < all.length; npi++) {
          if (all[npi].cell[2] >= 20 && all[npi].cell[3] >= 12) numDraw++; else numSkip++;
        }
      }

      /* 书签目录：一页一条，跳到它落在的那张贴纸里这一页缩放后的左上角（/XYZ，放大率留空）。
         同一页拼了几格只留最早那一格——书签回答的是「这一页在哪」，不是「摆在哪几格」；
         默认不搬原件自己的书签：拼完页码全变了，照着旧 Dest 翻译只会指错地方。 */
      var bmOn = opts.outline !== false;
      var bmItems = [], bmSeen = {}, bmDup = 0;
      if (bmOn) {
        for (var bi = 0; bi < all.length; bi++) {
          var bcell = all[bi];
          if (bmSeen[bcell.page]) { bmDup++; continue; }
          bmSeen[bcell.page] = true;
          bmItems.push({ title: '第 ' + bcell.page + ' 页', url: '', page: bcell.sheet - 1,
            xyz: [round4(bcell.box[0]), round4(bcell.box[1] + bcell.box[3])], children: [] });
        }
      }
      /* 「沿用原件书签」（轮 23，可选，默认关）：按原层级搬原件 /Outlines，每条 Dest 里的
         源页翻成「这一页第一次落在的那一格」（这一页缩放后的左上角 /XYZ）。目标页没拼进来的节点保住
         标题与层级、但不写 Dest——点不动也比指到错地方强，并按条计数。原件一条书签都没有时
         退回上面那套「每页一条」，报告里写明是退回来的，不假装搬过。 */
      var bmMode = 'pages', bmMapped = 0, bmDropped = 0, bmFallback = '';
      if (bmOn && opts.outlineSource === true) {
        var srcOl = tryReadOutline(L, doc);
        if (!srcOl.length) {
          bmFallback = 'empty';
        } else {
          bmMode = 'source';
          bmDup = 0;
          var firstAt = {};
          for (var fq = 0; fq < all.length; fq++) {
            if (firstAt[all[fq].page] == null) firstAt[all[fq].page] = all[fq];
          }
          var mapTree = function (nodes) {
            var outT = [];
            for (var mt = 0; mt < nodes.length; mt++) {
              var sn = nodes[mt];
              var skids = mapTree(sn.children || []);
              var hit = (sn.page >= 0 && firstAt[sn.page + 1]) ? firstAt[sn.page + 1] : null;
              if (hit) bmMapped++;
              else if (sn.page >= 0) bmDropped++;
              if (hit || skids.length || sn.url) {
                outT.push({ title: sn.title || '', url: sn.url || '',
                  page: hit ? hit.sheet - 1 : -1,
                  xyz: hit ? [round4(hit.box[0]), round4(hit.box[1] + hit.box[3])] : null,
                  children: skids });
              }
            }
            return outT;
          };
          bmItems = mapTree(srcOl);
        }
      }
      var bmCount = 0;
      var countTree = function (nodes) {
        for (var ct = 0; ct < nodes.length; ct++) {
          bmCount++;
          countTree(nodes[ct].children || []);
        }
      };
      countTree(bmItems);

      /* 批注 / 链接：先按版式算清「这一趟搬走哪些、哪些跳转目标没拼进来」——干跑也照实报；
         真拼接时逐格复刻，报告与产物吃同一份计划，不许报告说有、产物里却找不到。 */
      var carry = opts.annots !== false;
      var sheetOfSrc = {};
      for (var hs = 0; hs < all.length; hs++) if (sheetOfSrc[all[hs].src] == null) sheetOfSrc[all[hs].src] = all[hs].sheet - 1;
      var resolveDest = makeDestLookup(L, doc);
      var planCache = {};
      var planOf = function (pno) {
        if (planCache[pno]) return planCache[pno];
        var arr = src[pno - 1].node.Annots ? src[pno - 1].node.Annots() : null;
        var items = [];
        if (arr && arr.size()) {
          for (var ai = 0; ai < arr.size(); ai++) {
            var ref = arr.get(ai), d = doc.context.lookup(ref);
            if (!d || !d.get) continue;
            var sub = String(doc.context.lookup(d.get(L.PDFName.of('Subtype'))) || '');
            var item = { ref: ref, sub: sub, kind: 'other', internal: false, targetSheet: null, reply: false };
            if (sub === '/Widget') {
              item.kind = 'widget';
              /* 控件的外观流不在页面内容流里，嵌页时整块丢掉——已填的值到拼版产物上就看不见了。
                 这里把「该画哪一条外观」先挑出来（/AS 指的那个状态；没有 /AS 就取第一条），
                 /Rect 一起记下，后面逐格按 §12.5.5 的外观矩阵摆到纸面上。 */
              var wap = pickWidgetAp(L, doc.context, d);
              if (wap) { item.ap = wap.ap; item.apDict = wap.apDict; item.rect = wap.rect; }
            }
            else if (sub === '/Popup') item.kind = 'popup';
            else if (sub === '/Link') {
              item.kind = 'link';
              var sd = d.get(L.PDFName.of('Dest'));
              if (sd == null) {
                var ac = d.get(L.PDFName.of('A')), ad = ac != null ? doc.context.lookup(ac) : null;
                var as = ad && ad.get ? doc.context.lookup(ad.get(L.PDFName.of('S'))) : null;
                if (as && String(as) === '/GoTo') sd = ad.get(L.PDFName.of('D'));
              }
              if (sd != null) {
                item.internal = true;
                var tgt = resolveDest(sd);
                if (tgt && sheetOfSrc[tgt.index] != null) item.targetSheet = sheetOfSrc[tgt.index];
              }
            }
            if (d.has(L.PDFName.of('IRT'))) item.reply = true;
            items.push(item);
          }
        }
        planCache[pno] = items;
        return items;
      };
      var aStats = { on: carry, carried: 0, widgets: 0, links: 0, linksMapped: 0,
        linksDropped: 0, popups: 0, replies: 0, byType: {} };
      if (carry) {
        for (var ca = 0; ca < all.length; ca++) {
          var pit = planOf(all[ca].page);
          for (var pa = 0; pa < pit.length; pa++) {
            var pv = pit[pa];
            if (pv.kind === 'widget') { aStats.widgets++; continue; }
            if (pv.kind === 'popup') { aStats.popups++; continue; }
            aStats.carried++;
            if (pv.sub) aStats.byType[pv.sub] = (aStats.byType[pv.sub] || 0) + 1;
            if (pv.kind === 'link') {
              aStats.links++;
              if (pv.targetSheet != null) aStats.linksMapped++;
              else if (pv.internal) aStats.linksDropped++;
            }
            if (pv.reply) aStats.replies++;
          }
        }
      }
      /* 控件外观压平（默认开）：页面当表单嵌进纸里时只带内容流，/AP 上的已填值不进纸——
         不压平就是「屏幕上看得见、打出来没有」。逐个控件数一遍能画几条、哪几个没有外观流；
         关掉这个开关时照样报出「有几个控件的值没印到纸上」，不装作没有控件。 */
      var flatOn = opts.flat !== false;
      var flatInfo = { on: flatOn, widgets: 0, drawn: 0, noAp: 0 };
      for (var fq0 = 0; fq0 < all.length; fq0++) {
        var fls = planOf(all[fq0].page);
        for (var fi0 = 0; fi0 < fls.length; fi0++) {
          if (fls[fi0].kind !== 'widget') continue;
          flatInfo.widgets++;
          if (!flatOn) continue;
          if (fls[fi0].ap) flatInfo.drawn++; else flatInfo.noAp++;
        }
      }
      /* 逐格缩放的真实上下限：全部是放大时（小页拼进大格子）下限也该是那个放大倍数，
         拿 1 兜底会把「缩到多少」说成「缩到 1 倍」，那是另一种假话 */
      var minK = Infinity, maxK = 0, tinyN = 0;
      for (var ki = 0; ki < all.length; ki++) {
        if (all[ki].k < minK) minK = all[ki].k;
        if (all[ki].k > maxK) maxK = all[ki].k;
        if (all[ki].k < 0.25) tinyN++;
      }
      var rep = {
        rows: rows, cols: cols, per: per, order: order, sheetName: sheetName,
        sheet: [round4(SW), round4(SH)],
        orient: (opts.orient === 'l' || opts.orient === 'landscape') ? 'l' : 'p',
        margin: margin, gap: gap, border: border, uniform: uniK,
        cell: [round4(cellW), round4(cellH)],
        pagesIn: pick.length, total: total, sheets: sheets.length,
        placed: all.length, empty: sheets.length * per - all.length,
        minScale: round4(minK), maxScale: round4(maxK), tiny: tinyN,
        cells: all.map(function (x) {
          /* 这一格压平了几条控件外观：逐格报，反查才能按张核「Do 次数 = 格子数 + 压平条数」 */
          var fx = 0;
          if (flatOn) {
            var fxl = planOf(x.page);
            for (var fxi = 0; fxi < fxl.length; fxi++) if (fxl[fxi].kind === 'widget' && fxl[fxi].ap) fx++;
          }
          return { sheet: x.sheet, slot: x.slot, page: x.page, row: x.row, col: x.col, rot: x.rot,
            crop: x.crop.map(round4), cell: x.cell.map(round4), box: x.box.map(round4), k: round4(x.k),
            flat: fx };
        }),
        perSheet: sheets.map(function (s, sxi) {
          /* 一整面都是补白（只挑一页做小册子时真有这种面）：格子数 0 也要照实报，不许漏报这一张 */
          return { sheet: sxi + 1, pages: s.cells.map(function (x) { return x.page; }).join(','),
            n: s.cells.length, filled: s.cells.length + '/' + per,
            scales: s.cells.map(function (x) { return round4(x.k); }).join('/') };
        }),
        /* 小册子的配页表：逐面报「左格 / 右格各摆原第几页」，0 = 这一格补的白页。
           界面与探针都照这张表核对折完以后的读序，不许只报一句「已经按小册子排好」 */
        booklet: bk ? {
          on: true, pad: seq.length, blanks: blanks, faces: sheets.length,
          flip: SW >= SH ? 'long' : 'short',
          hint: '双面打印 · ' + (SW >= SH ? '长边翻转' : '短边翻转'),
          grid: sheets.map(function (s) {
            var a = [0, 0];
            for (var gi = 0; gi < s.cells.length; gi++) a[s.cells[gi].col] = s.cells[gi].page;
            return a;
          })
        } : null,
        check: null
      };
      rep.annots = aStats;
      rep.flat = flatInfo;
      rep.outline = { on: bmOn, mode: bmMode, items: bmCount, dup: bmDup,
        mapped: bmMapped, dropped: bmDropped };
      if (bmFallback) rep.outline.fallback = bmFallback;
      rep.pageNum = { on: numOn, drawn: numDraw, skipped: numSkip, size: 7 };

      if (opts.dryRun) {
        return { bytes: null, nup: rep, pages: total, inputBytes: input.length, outputBytes: 0 };
      }

      /* 一次把要用的源页全嵌进来：pdf-lib 的嵌页共用一台对象拷贝机，
         同一次调用里被多页共享的字体只抄一份；一页一嵌就会照着页数把字体抄 N 遍 */
      var out = await L.PDFDocument.create({ updateMetadata: false });
      copyMeta(L, doc, out);
      /* 全格都太小、一处都不印时连字体都不嵌，免得产物里留一张没人用的 Helvetica */
      var numFont = numOn && numDraw ? await out.embedFont(L.StandardFonts.Helvetica) : null;
      var boxes = [], mats = [], stashes = [];
      try {
        for (var ui = 0; ui < uniq.length; ui++) {
          PT.checkCancel();
          var uix = uniq[ui], gu = geomOf(src[uix]);
          /* 先把批注上「指向别页」的引用摘掉再嵌页（同 buildFrom 的理由），
             清单留着，后面逐格复刻时按它 copy；最后原样还原用户文件。 */
          var st0 = stripPageLinks(L, doc, uix);
          st0.detached = detachAnnots(L, doc, uix);
          stashes.push(st0);
          var gu2 = gu.m;
          boxes.push({ left: gu2.x0, bottom: gu2.y0, right: gu2.x0 + gu2.W, top: gu2.y0 + gu2.H });
          /* /Matrix 一律给单位阵：裁切框与正文用同一套坐标，摆位与归零全靠纸上的 cm */
          mats.push([1, 0, 0, 1, 0, 0]);
        }
        var eps = await out.embedPages(uniq.map(function (ix) { return src[ix]; }), boxes, mats);
        var epBySrc = {};
        for (var ei = 0; ei < uniq.length; ei++) epBySrc[uniq[ei]] = eps[ei];
        /* 外观流深拷贝：pdf-lib 的拷贝机连同 /Resources 里的字体、嵌套表单一起抄过来，
           手写一份「只抄流不抄资源」的版本会在缺 /Helv 的件上画出一片空白。同一控件只抄一份。 */
        var apCopier = flatOn ? L.PDFObjectCopier.for(doc.context, out.context) : null;
        var apCache = {};
        var apRefOf = function (item) {
          if (apCopier == null) return null;
          if (item.ap instanceof L.PDFRef) {
            var tag = refTag(item.ap);
            if (apCache[tag]) return apCache[tag];
            var c1 = apCopier.copy(item.ap);
            if (!(c1 instanceof L.PDFRef)) c1 = out.context.register(c1);
            apCache[tag] = c1;
            return c1;
          }
          var c2 = apCopier.copy(item.ap);
          return (c2 instanceof L.PDFRef) ? c2 : out.context.register(c2);
        };
        /* 先把所有纸建出来再填：链接可能指向后面的那张纸，目标页得先在册 */
        var outPages = [];
        for (var p0 = 0; p0 < sheets.length; p0++) { PT.checkCancel(); outPages.push(out.addPage([SW, SH])); }
        for (var s2 = 0; s2 < sheets.length; s2++) {
          PT.checkCancel();
          var page = outPages[s2];
          var ops = [], brects = [];
          for (var c2 = 0; c2 < sheets[s2].cells.length; c2++) {
            var cell = sheets[s2].cells[c2];
            var nm = String(page.node.newXObject('PTpg', epBySrc[cell.src].ref));
            ops.push('q', nupOps(cell.mat) + ' cm', nm + ' Do', 'Q');
            if (flatOn) {
              /* 控件外观：先按摆位矩阵进到源页用户空间，按 /Rect 裁一刀，再套外观矩阵画出来。
                 不裁的话，宽高比与 Rect 不一致的外观会溢出到格子外面去。 */
              var wpl = planOf(cell.page);
              for (var wpi = 0; wpi < wpl.length; wpi++) {
                var wit = wpl[wpi];
                if (wit.kind !== 'widget' || !wit.ap) continue;
                var apRef = apRefOf(wit);
                if (!apRef) continue;
                var apNm = String(page.node.newXObject('PTap', apRef));
                var apA = appMatrix(L, doc.context, wit.apDict, wit.rect);
                ops.push('q', nupOps(cell.mat) + ' cm',
                  round4(wit.rect[0]) + ' ' + round4(wit.rect[1]) + ' ' +
                    round4(wit.rect[2] - wit.rect[0]) + ' ' + round4(wit.rect[3] - wit.rect[1]) + ' re W n',
                  'q', nupOps(apA) + ' cm', apNm + ' Do', 'Q', 'Q');
              }
            }
            if (border) brects.push(cell.box);
          }
          if (brects.length) {
            ops.push('q', '0 0 0 RG', '0.6 w');
            for (var bi = 0; bi < brects.length; bi++) {
              ops.push(round4(brects[bi][0]) + ' ' + round4(brects[bi][1]) + ' ' +
                round4(brects[bi][2]) + ' ' + round4(brects[bi][3]) + ' re S');
            }
            ops.push('Q');
          }
          if (numOn) {
            var fkey = null;
            for (var nc = 0; nc < sheets[s2].cells.length; nc++) {
              var ncl = sheets[s2].cells[nc];
              if (ncl.cell[2] < 20 || ncl.cell[3] < 12) continue;
              if (!fkey) fkey = String(page.node.newFontDictionary('PTnum', numFont.ref));
              var ntxt = 'p.' + ncl.page;
              var ntw = numFont.widthOfTextAtSize(ntxt, 7);
              ops.push('BT', fkey + ' 7 Tf', '0.45 0.45 0.45 rg',
                '1 0 0 1 ' + round4(ncl.cell[0] + (ncl.cell[2] - ntw) / 2) + ' ' +
                  round4(ncl.cell[1] + 2.5) + ' Tm',
                '(' + ntxt + ') Tj', 'ET');
            }
          }
          page.node.set(L.PDFName.of('Contents'), out.context.register(out.context.stream(ops.join('\n'))));
          if (carry) {
            for (var ac = 0; ac < sheets[s2].cells.length; ac++) {
              var acell = sheets[s2].cells[ac];
              var items = planOf(acell.page);
              var movable = [];
              for (var mi = 0; mi < items.length; mi++) {
                if (items[mi].kind === 'other' || items[mi].kind === 'link') movable.push(items[mi]);
              }
              if (movable.length) {
                copySheetAnnots(L, doc.context, out.context, movable, acell, page, outPages, matPoint);
              }
            }
          }
        }
      } finally {
        for (var z = 0; z < stashes.length; z++) {
          restoreAnnots(stashes[z].detached);
          restorePageLinks(L, doc, stashes[z]);
        }
      }
      /* 书签写不进去不该毁掉整份拼版，但报告也不许还说自己写了 */
      if (bmItems.length) {
        try { writeOutline(L, out, bmItems); } catch (e) {
          rep.outline = { on: bmOn, mode: bmMode, items: 0, dup: bmDup,
            mapped: bmMapped, dropped: bmDropped, err: (e && e.message) || String(e) };
        }
      }

      var outBytes = await out.save({ useObjectStreams: opts.useObjectStreams !== false });
      /* 自查：把产物重读一遍，逐张纸数「资源里挂了几张表单」，跟版式算出来的格子数对，
         顺带核对纸的尺寸确实是排好的那个。画没画上，不能只信自己那一趟循环。 */
      if (outBytes && opts.verify !== false) {
        var back = await this.load(outBytes, {});
        var bp = back.getPages(), mismatch = [], formTot = 0, annotTot = 0, fontTot = 0;
        for (var k2 = 0; k2 < bp.length; k2++) {
          var res2 = bp[k2].node.Resources();
          var xs = res2 ? res2.lookup(L.PDFName.of('XObject')) : null;
          var nf = 0;
          if (xs && typeof xs.keys === 'function') {
            var nk = xs.keys();
            for (var z2 = 0; z2 < nk.length; z2++) {
              var ob = xs.lookup(nk[z2]);
              var od = ob && ob.dict ? ob.dict : ob;
              if (od && od.get && String(od.get(L.PDFName.of('Subtype')) || '') === '/Form') nf++;
            }
          }
          formTot += nf;
          var want = k2 < sheets.length ? sheets[k2].cells.length : -1;
          /* 压平的控件外观也是一个 /Subtype /Form 的 XObject，资源名挂在同一张纸上，得算进去 */
          if (k2 < sheets.length && flatOn) {
            for (var fw2 = 0; fw2 < sheets[k2].cells.length; fw2++) {
              var fwl2 = planOf(sheets[k2].cells[fw2].page);
              for (var fwi2 = 0; fwi2 < fwl2.length; fwi2++) {
                if (fwl2[fwi2].kind === 'widget' && fwl2[fwi2].ap) want++;
              }
            }
          }
          if (nf !== want) mismatch.push('第 ' + (k2 + 1) + ' 张 ' + nf + '/' + want);
          var anArr = bp[k2].node.Annots ? bp[k2].node.Annots() : null;
          var gotA = anArr && anArr.size ? anArr.size() : 0;
          var wantA = 0;
          if (carry && k2 < sheets.length) {
            for (var wa = 0; wa < sheets[k2].cells.length; wa++) {
              var wl = planOf(sheets[k2].cells[wa].page);
              for (var wi = 0; wi < wl.length; wi++) if (wl[wi].kind === 'other' || wl[wi].kind === 'link') wantA++;
            }
          }
          annotTot += gotA;
          if (gotA !== wantA) mismatch.push('第 ' + (k2 + 1) + ' 张批注 ' + gotA + '/' + wantA);
          var wantF = 0;
          if (numOn && k2 < sheets.length) {
            for (var wf = 0; wf < sheets[k2].cells.length; wf++) {
              if (sheets[k2].cells[wf].cell[2] >= 20 && sheets[k2].cells[wf].cell[3] >= 12) { wantF = 1; break; }
            }
          }
          var fr = res2 ? res2.lookup(L.PDFName.of('Font')) : null;
          var gotF = (fr && typeof fr.keys === 'function') ? fr.keys().length : 0;
          fontTot += gotF;
          if (gotF !== wantF) mismatch.push('第 ' + (k2 + 1) + ' 张页码字体 ' + gotF + '/' + wantF);
          if (Math.abs(bp[k2].getWidth() - SW) > 0.01 || Math.abs(bp[k2].getHeight() - SH) > 0.01) {
            mismatch.push('第 ' + (k2 + 1) + ' 张纸 ' + Math.round(bp[k2].getWidth()) + '×' + Math.round(bp[k2].getHeight()));
          }
        }
        if (bp.length !== sheets.length) mismatch.push('张数 ' + bp.length + '/' + sheets.length);
        /* 书签数从产物自己重新数一遍（读的是写进去的那棵 /Outlines），不信刚才那趟循环 */
        var olGot = 0;
        try {
          var countBack = function (nodes) {
            var t = 0;
            for (var cb = 0; cb < nodes.length; cb++) t += 1 + countBack(nodes[cb].children || []);
            return t;
          };
          olGot = countBack(readOutline(L, back));
        } catch (e) { olGot = -1; }
        if (!rep.outline.err && olGot !== bmCount) mismatch.push('书签 ' + olGot + '/' + bmCount);
        rep.check = { sheets: bp.length, forms: formTot, annots: annotTot, fonts: fontTot, outline: olGot, mismatch: mismatch };
      }
      return { bytes: outBytes, nup: rep, pages: total, inputBytes: input.length, outputBytes: outBytes.length };
    },

    /* 合并多份（各自可指定页范围，1 基；不传=整份）
       opts.bookmarkMode: 'file' 每文件一组（默认） | 'flat' 全部平铺 | 'none' 不要书签 */
    async merge(items, opts) {
      var L = lib();
      opts = opts || {};
      var bmMode = opts.bookmarkMode || 'file';
      var out = await L.PDFDocument.create({ updateMetadata: false });
      var perFile = [], offset = 0;
      var stats = { annots: 0, links: 0, linksOut: 0, fields: 0 };
      var fieldCtx = { fields: [], names: {}, groups: {} };
      var labelByOut = [], hasLabels = false, formSrc = null;
      for (var i = 0; i < items.length; i++) {
        PT.checkCancel();
        var it = items[i];
        var src = await this.load(it.bytes, opts);
        if (!formSrc && src.catalog.get(L.PDFName.of('AcroForm'))) formSrc = src;
        var pages = (it.pages && it.pages.length)
          ? it.pages.map(function (p) { return p - 1; })
          : Array.from({ length: src.getPageCount() }, function (_, k) { return k; });
        // 先把这些页里指向别页的引用摘掉，复制完再恢复；否则 pdf-lib 会把链接目标页也拷进来
        var stashes = [];
        for (var sp = 0; sp < pages.length; sp++) stashes.push(stripPageLinks(L, src, pages[sp]));
        var copied;
        try {
          copied = await out.copyPages(src, pages);
        } finally {
          for (var rp = 0; rp < pages.length; rp++) restorePageLinks(L, src, stashes[rp]);
        }
        var outPages = [], srcToOut = {};
        copied.forEach(function (p, k) {
          outPages.push(out.addPage(p));
          if (srcToOut[pages[k]] == null) srcToOut[pages[k]] = outPages[k];
        });
        var resolveDest = makeDestLookup(L, src);
        fieldCtx.docScope = 'i' + i;
        for (var k2 = 0; k2 < outPages.length; k2++) {
          fixCopiedPage(L, out, src, outPages[k2], stashes[k2], srcToOut, resolveDest, stats, fieldCtx);
        }
        var entries = readLabelEntries(L, src);
        if (entries.length) hasLabels = true;
        for (var k3 = 0; k3 < pages.length; k3++) {
          labelByOut[offset + k3] = entries.length ? labelAt(entries, pages[k3]) : null;
        }
        if (opts.keepOutline !== false && bmMode !== 'none') {
          var tree = tryReadOutline(L, src);
          if (tree.length) {
            var m = {};
            pages.forEach(function (p, k) { if (m[p] == null) m[p] = offset + k; });
            perFile.push({ title: it.title || ('第 ' + (i + 1) + ' 个文件'), tree: translateTree(tree, m), firstOut: offset });
          }
        }
        offset += pages.length;
        if (opts.onProgress) opts.onProgress(i + 1, items.length);
      }
      try { out.setProducer('分页拆分工具'); } catch (e) {}
      attachAcroForm(L, out, formSrc, fieldCtx.fields, stats);
      if (hasLabels) {
        for (var lb = 0; lb < offset; lb++) {
          if (!labelByOut[lb]) labelByOut[lb] = { style: 'D', prefix: '', number: lb + 1, text: String(lb + 1) };
        }
        stats.labels = writePageLabels(out, labelByOut);
      }
      if (perFile.length) {
        try {
          var nodes;
          if (bmMode === 'flat') {
            nodes = [];
            perFile.forEach(function (g) { nodes = nodes.concat(g.tree); });
          } else {
            nodes = groupTree(perFile);
          }
          writeOutline(L, out, nodes);
        } catch (e) {}
      }
      out.ptStats = stats;
      return { data: await out.save({ useObjectStreams: true }), stats: stats };
    },

    /* 跨文件混排整理：items 按输出顺序 = [{bytes, page:1基, rotate?} | {blank:[宽,高]}]。
       连续同一来源的页合并成一次复制；每份来源的目录各自翻译，
       只有一份来源时平铺（和 rearrange 一致），多份时按文件名归组 */
    async arrangeMulti(items, opts) {
      var L = lib();
      opts = opts || {};
      var cache = new Map();   // bytes 对象 → {doc, tree, name}
      var order = [];          // 来源出现顺序（bytes 对象）
      var formSrc = null;
      for (var i = 0; i < items.length; i++) {
        var it0 = items[i];
        if (!it0 || it0.blank) continue;
        if (!cache.has(it0.bytes)) {
          var doc = await this.load(it0.bytes, opts);
          var tree = opts.keepOutline === false ? null : tryReadOutline(L, doc);
          if (!formSrc && doc.catalog.get(L.PDFName.of('AcroForm'))) formSrc = doc;
          cache.set(it0.bytes, { doc: doc, tree: tree, name: it0.name || ('第 ' + (order.length + 1) + ' 个文件'),
                                 sn: it0.full || it0.name || ('第 ' + (order.length + 1) + ' 个文件') });
          order.push(it0.bytes);
        }
      }
      var out = await L.PDFDocument.create({ updateMetadata: false });
      if (order.length) copyMeta(L, cache.get(order[0]).doc, out);
      var outIdx = 0;
      var stamps = [];           // 每页要盖的来源标记（盖章关掉时也照填，省一套分支）
      var crops = [];            // 每页的页边留白，null = 不裁
      var outPages = [], outStash = [];   // 输出页对象 / 每页复制前摘下来的链接凭据
      var used = new Map();    // bytes 对象 → {out:[输出页0基], in:[对应输入页0基]}
      var stats = { annots: 0, links: 0, linksOut: 0, fields: 0 };
      var fieldCtx = { fields: [], names: {}, groups: {} };
      var labelByOut = [], hasLabels = false;
      var r = 0;
      while (r < items.length) {
        PT.checkCancel();
        var it = items[r];
        if (it && it.blank) {
          var dim = Array.isArray(it.blank) ? it.blank : [it.blank.width || 595.28, it.blank.height || 841.79];
          outPages.push(out.addPage(dim));
          outStash.push(null);
          labelByOut.push(null);
          stamps.push(null);
          crops.push(null);
          outIdx++;
          r++;
          continue;
        }
        var key = it.bytes;
        var q = r;
        while (q < items.length && items[q] && !items[q].blank && items[q].bytes === key) q++;
        var s = cache.get(key);
        var run = items.slice(r, q);
        var inds = run.map(function (x) { return (x.page != null ? x.page : x.src) - 1; });
        var stashes = [];
        for (var si = 0; si < inds.length; si++) stashes.push(stripPageLinks(L, s.doc, inds[si]));
        var copied;
        try {
          copied = await out.copyPages(s.doc, inds);
        } finally {
          for (var ri = 0; ri < inds.length; ri++) restorePageLinks(L, s.doc, stashes[ri]);
        }
        for (var k = 0; k < copied.length; k++) {
          var spec = run[k];
          if (spec.rotate != null) copied[k].setRotation(L.degrees(((spec.rotate % 360) + 360) % 360));
          outPages.push(out.addPage(copied[k]));
          outStash.push(stashes[k]);
          if (!used.has(key)) used.set(key, { out: [], in: [] });
          var u = used.get(key);
          u.out.push(outIdx);
          u.in.push(inds[k]);
          stamps.push(stampLine(s.sn, inds[k] + 1));
          crops.push(spec.crop || null);
          outIdx++;
        }
        r = q;
      }
      // 所有输出页都就位后，再按来源分别接回注释 / 内部链接 / 表单
      for (var g = 0; g < order.length; g++) {
        var key2 = order[g], u2 = used.get(key2), s2 = cache.get(key2);
        if (!u2) continue;
        var srcToOut = {}, resolveDest = makeDestLookup(L, s2.doc);
        fieldCtx.docScope = 'u' + g;
        for (var j = 0; j < u2.in.length; j++) if (srcToOut[u2.in[j]] == null) srcToOut[u2.in[j]] = outPages[u2.out[j]];
        for (var j2 = 0; j2 < u2.in.length; j2++) {
          fixCopiedPage(L, out, s2.doc, outPages[u2.out[j2]], outStash[u2.out[j2]], srcToOut, resolveDest, stats, fieldCtx);
        }
        var entries = readLabelEntries(L, s2.doc);
        if (entries.length) hasLabels = true;
        for (var j3 = 0; j3 < u2.in.length; j3++) {
          labelByOut[u2.out[j3]] = entries.length ? labelAt(entries, u2.in[j3]) : null;
        }
      }
      attachAcroForm(L, out, formSrc, fieldCtx.fields, stats);
      if (hasLabels) {
        for (var lb = 0; lb < labelByOut.length; lb++) {
          if (!labelByOut[lb]) labelByOut[lb] = { style: 'D', prefix: '', number: lb + 1, text: String(lb + 1) };
        }
        stats.labels = writePageLabels(out, labelByOut);
      }
      if (opts.keepOutline !== false) {
        var groups = [];
        for (var g2 = 0; g2 < order.length; g2++) {
          var u3 = used.get(order[g2]);
          var s3 = cache.get(order[g2]);
          if (!u3 || !s3.tree || !s3.tree.length) continue;
          var m = {};
          for (var jj = 0; jj < u3.in.length; jj++) if (m[u3.in[jj]] == null) m[u3.in[jj]] = u3.out[jj];
          groups.push({ title: s3.name, tree: translateTree(s3.tree, m), firstOut: u3.out[0] });
        }
        if (groups.length === 1) {
          try { writeOutline(L, out, groups[0].tree); } catch (e) {}
        } else if (groups.length > 1) {
          try { writeOutline(L, out, groupTree(groups)); } catch (e) {}
        }
      }
      await cropPages(out, crops);
      if (opts.stamp) {
        await stampPages(out, stamps, opts.stamp);
      }
      out.ptStats = stats;
      return { data: await out.save({ useObjectStreams: true }), stats: stats };
    },

    /* ---------- 按大小拆的预测器：只读内容流，不真拆 ---------- */

    // 给每个页面打「内容量」分（内容流 + 页面用到的图片/表单对象字节数），
    // 再用一次真实保存校准比例。模型：est(pages) ≈ base + Σ raw[i] × ratio + n × perPage。
    // 扫描件的内容流只有几行画图指令，真正的体积在图片对象里，所以必须把图片算进去；
    // 仍然测不出内容量时 usable=false，调用方退回真拆探路。
    async buildPredictor(bytes, opts) {
      var L = lib();
      var src = await this.load(bytes, opts);
      var total = src.getPageCount();
      var ctx = src.context;
      function streamBytes(o, depth) {
        if (depth > 8) return 0;
        try {
          if (o instanceof L.PDFRef) return streamBytes(ctx.lookup(o), depth + 1);
          if (o instanceof L.PDFStream) {
            if (o.contents && o.contents.length != null) return o.contents.length;
            try { return o.getContentsSize(); } catch (e) { return (o.getContents() || []).length; }
          }
          if (o instanceof L.PDFArray) {
            var s = 0;
            for (var i = 0; i < o.size(); i++) s += streamBytes(o.get(i), depth + 1);
            return s;
          }
        } catch (e) {}
        return 0;
      }
      // 页面资源里的 XObject（图片、表单）；表单再往里钻一层，防止图片嵌在表单里
      function xobjectBytes(node, depth) {
        if (depth > 4) return 0;
        try {
          var res = node.Resources ? node.Resources() : null;
          if (!res) return 0;
          var xo = res.lookup(L.PDFName.of('XObject'));
          if (!xo || !xo.keys) return 0;
          var sum = 0;
          var keys = xo.keys();
          for (var k = 0; k < keys.length; k++) {
            var obj = xo.get(keys[k]);
            if (obj instanceof L.PDFRef) obj = ctx.lookup(obj);
            if (!(obj instanceof L.PDFStream)) continue;
            var st = null;
            try { st = obj.dict.get(L.PDFName.of('Subtype')); } catch (e) {}
            var stName = st ? String(st) : '';
            var isImage = stName === '/Image' ||
              !!(st && st.asString && (st.asString() === 'Image' || st.asString() === '/Image'));
            if (isImage) {
              // 图片按编码后的字节算（扫描件的大头）
              sum += (obj.contents && obj.contents.length != null) ? obj.contents.length : streamBytes(obj, 8);
            } else {
              // Form：内容流 + 它自己的资源
              sum += streamBytes(obj, 8);
              var sub = obj.dict && obj.dict.get(L.PDFName.of('Resources'));
              if (sub instanceof L.PDFRef) sub = ctx.lookup(sub);
              if (sub && sub.lookup) sum += xobjectBytes({ Resources: function () { return sub; } }, depth + 1);
            }
          }
          return sum;
        } catch (e) { return 0; }
      }
      var raw = [], rawSum = 0;
      for (var i = 0; i < total; i++) {
        var v = 0;
        try {
          var page = src.getPage(i);
          v = streamBytes(page.node.Contents(), 0) + xobjectBytes(page.node, 0);
        } catch (e) {}
        raw.push(v);
        rawSum += v;
      }
      var model = { total: total, raw: raw, ratio: 1, base: 0, perPage: 40, usable: rawSum > 0 };
      if (model.usable) {
        try {
          var d = await PT.pdf.buildFrom(src, PT.rangeToArray(1, total).map(function (p) { return p - 1; }));
          model.realTotal = (await d.save({ useObjectStreams: true })).length;
          model.ratio = Math.max(0.01, (model.realTotal - total * model.perPage) / rawSum);
        } catch (e) { model.usable = false; }
      }
      model.est = function (pages) {
        var s = 0;
        for (var i = 0; i < pages.length; i++) s += raw[pages[i] - 1] || 0;
        return model.base + s * model.ratio + pages.length * model.perPage;
      };
      return model;
    },

    /* 找出「整份共用」的大资源：嵌入字体、跨页复用的图片。
       复制页面时，每份产物都会把自己用到的资源各带一份，所以这类资源会让拆分产物成倍膨胀
       （实测一份 11.9 MB / 26 页的 PDF，字体被 26 页共用 → 逐页拆出 307 MB）。 */
    async analyzeShared(bytes, opts) {
      var L = lib();
      var src = await this.load(bytes, opts);
      var ctx = src.context;
      var total = src.getPageCount();
      function deref(o) {
        return (o instanceof L.PDFRef) ? ctx.lookup(o) : o;
      }
      function sizeOf(o) {
        if (!o || !(o instanceof L.PDFStream)) return 0;
        if (o.contents && o.contents.length != null) return o.contents.length;
        try { return o.getContentsSize(); } catch (e) { return 0; }
      }
      function nameOf(o) {
        try { var s = o.get(L.PDFName.of('Subtype')); return s ? String(s) : ''; } catch (e) { return ''; }
      }
      /* 同一份字体/图片对象在源文件里只存一遍，但每个用到它的产物都会各带一份。
         所以「共用了几页」必须按对象本身去重，不能按名字或按页 —— pdf-lib 从 context
         取出的永远是同一个实例，用 Map 以实例为键最稳。 */
      var items = new Map();
      function note(obj, kind, label, pageNo) {
        if (!obj) return;
        var size = sizeOf(obj);
        if (!size) return;
        var it = items.get(obj);
        if (!it) items.set(obj, it = { kind: kind, label: label, bytes: size, pages: new Set() });
        it.pages.add(pageNo);
      }
      /* Type0（CID）字体的字库藏在 DescendantFonts[0] 的 FontDescriptor 里，
         简单字体直接挂在字体字典的 FontDescriptor 上 —— 少钻一层就一个都找不到。 */
      function fontFile(fdict, pageNo) {
        if (!fdict || !fdict.lookup) return;
        var base = fdict;
        if (nameOf(base) === '/Type0') {
          var df = deref(base.lookup(L.PDFName.of('DescendantFonts')));
          if (df && df.size && df.size()) base = deref(df.get(0)) || base;
        }
        if (!base || !base.lookup) return;
        var desc = deref(base.lookup(L.PDFName.of('FontDescriptor')));
        if (!desc || !desc.lookup) return;
        var bf = '';
        try { var b = base.get(L.PDFName.of('BaseFont')) || fdict.get(L.PDFName.of('BaseFont')); bf = b ? String(b) : ''; } catch (e) {}
        var names = ['FontFile2', 'FontFile3', 'FontFile'];
        for (var i = 0; i < names.length; i++) {
          var ff = deref(desc.lookup(L.PDFName.of(names[i])));
          if (ff) { note(ff, 'font', bf.replace(/^\//, '') || '嵌入字体', pageNo); return; }
        }
      }
      function walkResources(res, pageNo, depth) {
        if (!res || !res.lookup || depth > 3) return;
        var fonts = deref(res.lookup(L.PDFName.of('Font')));
        if (fonts && fonts.keys) {
          var fk = fonts.keys();
          for (var a = 0; a < fk.length; a++) fontFile(deref(fonts.get(fk[a])), pageNo);
        }
        var xo = deref(res.lookup(L.PDFName.of('XObject')));
        if (xo && xo.keys) {
          var xk = xo.keys();
          for (var b = 0; b < xk.length; b++) {
            var obj = deref(xo.get(xk[b]));
            if (!obj) continue;
            if (nameOf(obj) === '/Image') {
              note(obj, 'image', '图片', pageNo);
            } else {
              var subRes = obj.dict ? deref(obj.dict.lookup(L.PDFName.of('Resources'))) : null;
              walkResources(subRes || obj, pageNo, depth + 1);
            }
          }
        }
      }
      /* /Resources 常写在页面树上级而不是单页上，统一走 resourcesOf() */
      var scanTo = total;
      if (opts && opts.maxPages && opts.maxPages < total) scanTo = opts.maxPages;
      for (var p = 0; p < scanTo; p++) {
        try {
          walkResources(resourcesOf(L, ctx, src.getPage(p).node), p + 1, 0);
        } catch (e) { /* 单页资源读歪了就跳过，别整个功能挂掉 */ }
      }
      var list = [];
      items.forEach(function (it) {
        list.push({ kind: it.kind, label: it.label, bytes: it.bytes, usedBy: it.pages.size });
      });
      list.sort(function (a, b) { return b.bytes * b.usedBy - a.bytes * a.usedBy; });
      // 逐页拆时，被 N 页共用的资源会从 1 份变成 N 份
      var extra = 0;
      list.forEach(function (it) { if (it.usedBy > 1) extra += it.bytes * (it.usedBy - 1); });
      return { pages: scanTo, allPages: total, sampled: scanTo < total, items: list.slice(0, 8), everyOneExtra: extra };
    },

    /* 导出内嵌图片。同一张图被多页复用只出一份 —— 键是对象实例本身，
       因为 context 对同一间接对象永远返回同一实例（这些流对象没有 .ref，不能拿 ref 当键）。
       DCTDecode 就是原始 JPEG、JPXDecode 就是原始 JP2，直接给编码后的字节；
       CCITT / JBIG2 / 带预测器的 Flate 在浏览器里没有可靠还原成位图的手段，
       只能记进 skipped，由界面说清楚「有几张没出来」而不是假装提取干净。 */
    async extractImages(bytes, opts) {
      var L = lib();
      var src = await this.load(bytes, opts);
      var ctx = src.context;
      var total = src.getPageCount();
      var scanTo = total;
      if (opts && opts.maxPages && opts.maxPages < total) scanTo = opts.maxPages;
      function deref(o) { return (o instanceof L.PDFRef) ? ctx.lookup(o) : o; }
      function dictOf(o) { return (o && o.dict) ? o.dict : o; }
      function val(o, n) { try { var d = dictOf(o); return d && d.get ? d.get(L.PDFName.of(n)) : null; } catch (e) { return null; } }
      function num(o, n) { var v = val(o, n); var x = parseInt(v ? String(v) : '', 10); return isFinite(x) ? x : 0; }
      var found = new Map();
      function take(obj, pageNo) {
        var it = found.get(obj);
        if (it) { if (it.pages.indexOf(pageNo) < 0) it.pages.push(pageNo); return; }
        var f = val(obj, 'Filter');
        if (f instanceof L.PDFArray) f = f.get(0);
        var fname = f ? String(f) : '';
        var ext = /DCT/i.test(fname) ? 'jpg' : (/JPX/i.test(fname) ? 'jp2' : null);
        var data = ext && obj.contents ? obj.contents : null;
        it = { ext: data ? ext : null, filter: fname || '（没有滤镜）', data: data,
               pages: [pageNo], width: num(obj, 'Width'), height: num(obj, 'Height') };
        found.set(obj, it);
      }
      function walk(res, pageNo, depth) {
        if (!res || typeof res.lookup !== 'function' || depth > 3) return;
        var xo = deref(res.lookup(L.PDFName.of('XObject')));
        if (!xo || !xo.keys) return;
        var ks = xo.keys();
        for (var i = 0; i < ks.length; i++) {
          var obj = deref(xo.get(ks[i]));
          if (!obj) continue;
          if (String(val(obj, 'Subtype') || '') === '/Image') take(obj, pageNo);
          else walk(deref(dictOf(obj).lookup ? dictOf(obj).lookup(L.PDFName.of('Resources')) : null) || obj, pageNo, depth + 1);
        }
      }
      for (var p = 0; p < scanTo; p++) {
        PT.checkCancel();
        try {
          walk(resourcesOf(L, ctx, src.getPage(p).node), p + 1, 0);
        } catch (e) { /* 单页读歪就跳过 */ }
      }
      var images = [], skipped = [];
      found.forEach(function (it) {
        if (it.data) images.push(it); else skipped.push({ filter: it.filter, pages: it.pages.slice(0, 3) });
      });
      images.sort(function (a, b) { return a.pages[0] - b.pages[0] || b.width * b.height - a.width * a.height; });
      images.forEach(function (it, i) { it.index = i + 1; it.bytes = it.data.length; });
      return { pages: scanTo, images: images, skipped: skipped };
    },

    /* 压缩：只把内嵌的照片/扫描图重压成更小的 JPEG，文字和矢量一概不碰。
       opts = {maxDpi:150, quality:0.72, minBytes:8192, keepIfBigger:true}
       返回 {bytes, stats, unchanged}；stats.replaced 是真正换掉的图片张数。 */
    async compress(bytes, opts, onProgress) {
      opts = opts || {};
      var L = lib();
      var doc = await this.load(bytes, opts);
      var ctx = doc.context;
      var pages = doc.getPages();
      var maxDpi = Math.max(36, Math.min(600, Number(opts.maxDpi) || 150));
      var quality = Math.max(0.2, Math.min(0.95, Number(opts.quality) || 0.72));
      var minBytes = opts.minBytes == null ? 8 * 1024 : opts.minBytes;
      var jobs = new Map();
      var skipped = {};
      function skip(r) { skipped[r] = (skipped[r] || 0) + 1; }

      function note(entry, obj, box, pageNo) {
        if (!obj || !obj.contents) return;
        var key = (entry instanceof L.PDFRef) ? entry.toString() : entry;
        var job = jobs.get(key);
        if (!job) {
          job = { ref: (entry instanceof L.PDFRef) ? entry : null, obj: obj, pages: [] };
          jobs.set(key, job);
        }
        if (job.pages.indexOf(pageNo) < 0) job.pages.push(pageNo);
        job.refW = Math.max(job.refW || 0, refWidthOf(L, obj, box));
      }

      function walk(res, box, pageNo, depth) {
        if (!res || typeof res.lookup !== 'function' || depth > 4) return;
        var xo = derefObj(L, ctx, res.lookup(L.PDFName.of('XObject')));
        if (!xo || !xo.keys) return;
        var ks = xo.keys();
        for (var i = 0; i < ks.length; i++) {
          var entry = xo.get(ks[i]);
          var obj = derefObj(L, ctx, entry);
          if (!obj) continue;
          if (String(dictGet(L, obj, 'Subtype') || '') === '/Image') note(entry, obj, box, pageNo);
          else {
            var sub = obj.dict ? derefObj(L, ctx, obj.dict.lookup(L.PDFName.of('Resources'))) : null;
            walk(sub || obj, box, pageNo, depth + 1);
          }
        }
      }

      for (var p = 0; p < pages.length; p++) {
        PT.checkCancel();
        try { walk(resourcesOf(L, ctx, pages[p].node), visibleWH(pages[p]), p + 1, 0); }
        catch (e) { /* 单页资源读歪就跳过 */ }
      }

      var list = [];
      jobs.forEach(function (job) {
        if (!job.ref) { skip('直接内嵌，改不了'); return; }
        var k = imageKind(L, ctx, job.obj);
        if (!k.ok) { skip(k.reason); return; }
        var n = job.obj.contents.length;
        if (n < minBytes) { skip('太小，不值得压'); return; }
        list.push({ job: job, kind: k.kind, gray: k.gray, before: n });
      });

      var st = { images: jobs.size, tried: list.length, replaced: 0, kept: 0, skipped: skipped,
                 inputBytes: bytesToU8(bytes).length, outputBytes: 0, saved: 0,
                 beforeBytes: 0, afterBytes: 0 };
      if (onProgress) onProgress(0, list.length);
      for (var i = 0; i < list.length; i++) {
        PT.checkCancel();
        var it = list[i];
        try {
          var tw = Math.round(((it.job.refW || 595) / 72) * maxDpi);
          var r = await reencodeImage(L, it.job.obj, it.kind, it.gray, tw, quality);
          if (r && r.data.length < it.before - 1024) {
            // 原地改这张流对象：不会在文件里多写一份新图片
            var s = it.job.obj;
            s.contents = r.data;
            s.dict.set(L.PDFName.of('Width'), L.PDFNumber.of(r.width));
            s.dict.set(L.PDFName.of('Height'), L.PDFNumber.of(r.height));
            s.dict.set(L.PDFName.of('ColorSpace'), L.PDFName.of(it.gray ? 'DeviceGray' : 'DeviceRGB'));
            s.dict.set(L.PDFName.of('BitsPerComponent'), L.PDFNumber.of(8));
            s.dict.set(L.PDFName.of('Filter'), L.PDFName.of('DCTDecode'));
            s.dict.set(L.PDFName.of('Length'), L.PDFNumber.of(r.data.length));
            ['DecodeParms', 'Decode', 'DL'].forEach(function (n) {
              try { s.dict.delete(L.PDFName.of(n)); } catch (e) {}
            });
            st.replaced++;
            st.beforeBytes += it.before;
            st.afterBytes += r.data.length;
          } else {
            st.kept++;
          }
        } catch (e) {
          st.kept++;   // 单张图失败就当没压，别拖垮整份文件
        }
        if (onProgress) onProgress(i + 1, list.length);
        if (i % 5 === 4) await new Promise(function (res) { setTimeout(res, 0); });
      }

      var input = bytesToU8(bytes);
      var outBytes = await doc.save({ useObjectStreams: true });
      st.outputBytes = outBytes.length;
      st.saved = Math.max(0, input.length - outBytes.length);
      if (outBytes.length >= input.length && opts.keepIfBigger !== false) {
        st.outputBytes = input.length; st.saved = 0;
        return { bytes: input, stats: st, unchanged: true };
      }
      return { bytes: outBytes, stats: st, unchanged: false };
    },

    /* 按目标体积反向压：从清晰档往下降，第一次达标就停；都不达标就交出最小的那份。 */
    async compressToSize(bytes, targetMB, opts, onProgress) {
      opts = opts || {};
      var input = bytesToU8(bytes);
      var target = Math.max(0.02, Number(targetMB) || 1) * 1024 * 1024;
      var empty = { images: 0, tried: 0, replaced: 0, kept: 0, skipped: {},
                    inputBytes: input.length, outputBytes: input.length, saved: 0,
                    beforeBytes: 0, afterBytes: 0 };
      if (input.length <= target) {
        return { bytes: input, stats: empty, ok: true, attempts: 0, targetBytes: target, alreadySmaller: true };
      }
      var base = Math.max(72, Math.min(300, Number(opts.maxDpi) || 150));
      var q0 = Math.max(0.4, Math.min(0.9, Number(opts.quality) || 0.72));
      var ratios = [[1, 1], [0.82, 0.94], [0.68, 0.88], [0.56, 0.82], [0.46, 0.76], [0.38, 0.68], [0.3, 0.6]];
      var best = { bytes: input, stats: empty, attempts: 0, targetBytes: target, ok: false };
      var seen = {}, attempts = 0, lastLen = input.length;
      for (var i = 0; i < ratios.length; i++) {
        PT.checkCancel();
        var dpi = Math.max(48, Math.round(base * ratios[i][0]));
        var q = Math.max(0.3, Math.round(q0 * ratios[i][1] * 100) / 100);
        var key = dpi + ':' + q;
        if (seen[key]) continue;
        seen[key] = 1;
        attempts++;
        var r = await this.compress(bytes, {
          maxDpi: dpi, quality: q, keepIfBigger: false,
          minBytes: opts.minBytes == null ? 6 * 1024 : opts.minBytes
        }, function (a, b) { if (onProgress) onProgress(a, b, attempts); });
        r.attempts = attempts; r.targetBytes = target;
        if (r.bytes.length < best.bytes.length) {
          r.ok = r.bytes.length <= target;
          best = r;
        }
        if (best.ok) break;
        // 再降一档体积没变、而且一张图都没换掉：说明这份文件主要是文字/矢量，降不出水了
        if (r.bytes.length >= lastLen - 1024 && r.stats.replaced === 0) break;
        lastLen = r.bytes.length;
      }
      best.attempts = attempts;
      /* 图片压到底还超：这份的大头多半不是图，而是一整份没子集化的字体（轮 7 实测 99.03%）。
         字体瘦身挂在最后一步，只在已经没达标时才出手。 */
      if (!best.ok && opts.subsetFonts !== false) {
        PT.checkCancel();
        var fr = await this.subsetFonts(best.bytes, {}, onProgress);
        if (fr && !fr.unchanged && fr.bytes && fr.bytes.length < best.bytes.length) {
          best.font = fr.stats;
          best.bytes = fr.bytes;
          best.ok = fr.bytes.length <= target;
        }
      }
      return best;
    },

    /* 每份产物的体积上限：只对确实超标的 PDF 做一次反向压（在加密之前跑，加密后图片流就压不动了）。
       就地改 files[i].data，附属文件（extra）与非 PDF 原样放过。
       压不下去（纯文字 / 图已经压到底）交出最小的那份并记进 over，由界面如实说「还是超」，
       而不是偷偷给一个标着「达标」的超标产物。 */
    async capOutputs(files, targetMB, opts, onProgress) {
      opts = opts || {};
      var mb = Number(targetMB);
      if (!isFinite(mb) || mb <= 0) throw new Error('每份上限的数值不对');
      var target = Math.max(0.02, mb) * 1024 * 1024;
      var res = { targetMB: mb, targetBytes: target, pdfs: 0, capped: 0, fonted: 0, over: [],
                  beforeBytes: 0, afterBytes: 0 };
      for (var i = 0; i < files.length; i++) {
        var o = files[i];
        if (!o || o.extra || !o.data || !/\.pdf$/i.test(o.name || '')) continue;
        res.pdfs++;
        res.beforeBytes += o.data.length;
        if (o.data.length <= target) { res.afterBytes += o.data.length; continue; }
        PT.checkCancel();
        var r = await this.compressToSize(o.data, mb, opts);
        if (r && r.font) res.fonted++;
        if (r && r.bytes && r.bytes.length < o.data.length) {
          o.capFrom = o.data.length;
          o.data = r.bytes;
        }
        res.afterBytes += o.data.length;
        if (o.data.length <= target) res.capped++;
        else res.over.push({ name: o.name, bytes: o.data.length, capFrom: o.capFrom || o.data.length });
        if (onProgress) onProgress(i + 1, files.length, o.name);
      }
      return res;
    },

    /* 字体瘦身（子集化）：把嵌在文件里的 TrueType 削成「这份文件真的用到的那些字形」。
       图片重压治得了扫描件，治不了一整份没子集化的字体（轮 7 实测：那份 12.49 MB 的件 99.03% 是字体）。
       口径：只要有一段可能印字的流读不出来，就整份不做 —— 宁可体积照旧，也不能把字删成空白。
       返回 {bytes, stats, unchanged}；stats.subset 是真瘦下来的字体个数。 */
    async subsetFonts(bytes, opts, onProgress) {
      opts = opts || {};
      var L = lib();
      var doc = await this.load(bytes, opts);
      var ctx = doc.context;
      var pages = doc.getPages();
      var input = bytesToU8(bytes);
      var st = { fonts: 0, tried: 0, subset: 0, kept: 0, skipped: {}, dropped: [], glyphs: 0, glyphsKept: 0,
                 streams: 0, inputBytes: input.length, outputBytes: input.length, saved: 0,
                 beforeBytes: 0, afterBytes: 0 };
      function skip(r) { st.skipped[r] = (st.skipped[r] || 0) + 1; }
      function arrItems(v) {
        if (!v) return [];
        if (typeof v.asArray === 'function') return v.asArray();
        if (typeof v.size === 'function' && typeof v.get === 'function') {
          var o = []; for (var i = 0; i < v.size(); i++) o.push(v.get(i)); return o;
        }
        return [];
      }
      function refOf(v) { return v instanceof L.PDFRef ? v.toString() : null; }

      /* AcroForm 的字段值可能被阅读器现画，我们不扫那部分 → 整份不做，如实报 */
      try {
        var rootObj = derefObj(L, ctx, ctx.trailerInfo && ctx.trailerInfo.Root);
        if (rootObj && dictGet(L, rootObj, 'AcroForm')) {
          skip('有表单，怕漏掉字段上的字');
          return { bytes: input, stats: st, unchanged: true };
        }
      } catch (e) { /* 读不到目录就当没有表单 */ }

      var texts = [], textSeen = {}, fontRefs = {};
      var usedBits = new Uint8Array(65536);
      var unreadable = 0;

      function addText(entry, obj) {
        var k = refOf(entry);
        if (!k || textSeen[k]) return;
        textSeen[k] = 1;
        if (!obj || !obj.contents) { skip('内联内容，改不了'); return; }
        texts.push(obj);
      }
      function addFont(entry, obj) {
        var k = refOf(entry);
        if (!k || fontRefs[k]) return;
        fontRefs[k] = obj;
      }

      /* 一页可能印字的地方：页面内容流 + 资源里的表单 XObject（连内嵌图也扫，图里的字归 OCR） */
      function walkRes(res, depth) {
        if (!res || typeof res.lookup !== 'function' || depth > 4) return;
        var xo = derefObj(L, ctx, res.lookup(L.PDFName.of('XObject')));
        if (xo && xo.keys) {
          var ks = xo.keys();
          for (var i = 0; i < ks.length; i++) {
            var entry = xo.get(ks[i]), obj = derefObj(L, ctx, entry);
            if (!obj) continue;
            if (String(dictGet(L, obj, 'Subtype') || '') === '/Image') continue;
            addText(entry, obj);
            walkRes(obj.dict ? derefObj(L, ctx, obj.dict.lookup(L.PDFName.of('Resources'))) : null, depth + 1);
          }
        }
        var fo = derefObj(L, ctx, res.lookup(L.PDFName.of('Font')));
        if (fo && fo.keys) {
          var fk = fo.keys();
          for (var j = 0; j < fk.length; j++) addFont(fo.get(fk[j]), derefObj(L, ctx, fo.get(fk[j])));
        }
      }

      for (var p = 0; p < pages.length; p++) {
        PT.checkCancel();
        var node = pages[p].node;
        var cont = derefObj(L, ctx, node.lookup ? node.lookup(L.PDFName.of('Contents')) : node.get(L.PDFName.of('Contents')));
        arrItems(cont).forEach(function (it) { addText(it, derefObj(L, ctx, it)); });
        if (cont && cont.contents) addText(node.get(L.PDFName.of('Contents')), cont);
        walkRes(resourcesOf(L, ctx, node), 0);
        /* 注释的出现流（AP）也印字，漏了就等于把批注里的字删了 */
        var an = derefObj(L, ctx, node.lookup ? node.lookup(L.PDFName.of('Annots')) : node.get(L.PDFName.of('Annots')));
        var alist = arrItems(an);
        for (var a = 0; a < alist.length; a++) {
          var ad = derefObj(L, ctx, alist[a]);
          var ap = ad && derefObj(L, ctx, dictGet(L, ad, 'AP'));
          if (!ap || !ap.keys) continue;
          var ak = ap.keys();
          for (var m = 0; m < ak.length; m++) {
            var s = derefObj(L, ctx, ap.get(ak[m]));
            addText(ap.get(ak[m]), s);
            if (s && s.dict) walkRes(derefObj(L, ctx, s.dict.lookup(L.PDFName.of('Resources'))), 1);
          }
        }
      }

      for (var t = 0; t < texts.length; t++) {
        var s2 = texts[t], filt = dictGet(L, s2, 'Filter');
        var body = null;
        if (!filt) body = s2.contents;
        else if (String(filt) === '/FlateDecode') body = await inflateZlib(s2.contents);
        if (!body) { unreadable++; continue; }
        st.streams++;
        var lex = lexContent(body);
        if (lex.bad) { unreadable++; continue; }
        for (var q = 0; q < lex.toks.length; q++) {
          var tk = lex.toks[q];
          if (tk.t !== 'str') continue;
          var bs = operandBytes(body, tk.a, tk.b);
          if (!bs) { unreadable++; continue; }
          /* 不追「这段用的是哪个字体」：把字节对当成 CID 全记下来，多留几个字形远比删错一个字便宜 */
          for (var z = 0; z < bs.length; z++) usedBits[bs[z]] = 1;
          for (var y = 0; y + 1 < bs.length; y += 2) usedBits[(bs[y] << 8) | bs[y + 1]] = 1;
        }
      }
      if (unreadable) {
        skip('有内容流读不出，整份不动');
        return { bytes: input, stats: st, unchanged: true };
      }

      var jobs = [], dropTags = {};
      Object.keys(fontRefs).forEach(function (k) {
        var f = fontRefs[k];
        if (!f) return;
        st.fonts++;
        var desc = null;
        if (String(dictGet(L, f, 'Subtype') || '') === '/Type0') {
          var dlist = arrItems(derefObj(L, ctx, dictGet(L, f, 'DescendantFonts')));
          desc = dlist.length ? derefObj(L, ctx, dlist[0]) : null;
          if (!desc) { skip('没有子字体'); return; }
          var c2g = dictGet(L, desc, 'CIDToGIDMap');
          if (c2g && !(c2g instanceof L.PDFRef) && String(c2g) !== '/Identity') { skip('CID 到字形要查表，不做'); return; }
          if (c2g instanceof L.PDFRef) { skip('CID 到字形要查表，不做'); return; }
        } else { skip('不是 CID 字体：一个字节可能指到任意字形，不做'); return; }
        if (String(dictGet(L, desc, 'Subtype') || '') === '/CIDFontType0') { skip('CFF 轮廓，这轮不做'); return; }
        var fd = derefObj(L, ctx, dictGet(L, desc, 'FontDescriptor'));
        if (!fd) { skip('没有字体描述'); return; }
        var fe = dictGet(L, fd, 'FontFile2');
        if (!fe) { skip('没有嵌入字体'); return; }
        if (dictGet(L, fd, 'FontFile3')) { skip('CFF 轮廓，这轮不做'); return; }
        var fs = derefObj(L, ctx, fe);
        if (!fs || !fs.contents) { skip('字体流读不出'); return; }
        var ff = dictGet(L, fs, 'Filter');
        if (ff && String(ff) !== '/FlateDecode') { skip('字体流不是 Flate'); return; }
        if (dictGet(L, fs, 'DecodeParms') || dictGet(L, fs, 'DP')) {
          skip('字体流带附加解码参数'); return;
        }
        jobs.push({ stream: fs, fd: fd, flate: !!ff });
      });
      st.tried = jobs.length;
      if (onProgress) onProgress(0, jobs.length);

      for (var wI = 0; wI < jobs.length; wI++) {
        PT.checkCancel();
        var job = jobs[wI];
        try {
          var raw = job.flate ? await inflateZlib(job.stream.contents) : job.stream.contents;
          if (!raw) { st.kept++; skip('字体流解不开'); continue; }
          var r = subsetTTF(raw, usedBits);
          if (!r) { st.kept++; skip('字体结构认不出'); continue; }
          var enc = job.flate ? await deflateZlib(r.data) : r.data;
          if (!enc) { st.kept++; skip('没有压缩器可用'); continue; }
          st.beforeBytes += job.stream.contents.length;
          job.stream.contents = enc;
          job.stream.dict.set(L.PDFName.of('Length'), L.PDFNumber.of(enc.length));
          if (job.flate) job.stream.dict.set(L.PDFName.of('Filter'), L.PDFName.of('FlateDecode'));
          else try { job.stream.dict.delete(L.PDFName.of('Filter')); } catch (e) {}
          job.fd.set(L.PDFName.of('Length1'), L.PDFNumber.of(r.data.length));
          st.afterBytes += enc.length;
          st.subset++; st.glyphs += r.glyphs; st.glyphsKept += r.kept;
          r.dropped.forEach(function (tg) { dropTags[tg] = 1; });
        } catch (e) {
          st.kept++; skip('这份字体改不了：' + ((e && e.message) || '未知'));
        }
        if (onProgress) onProgress(wI + 1, jobs.length);
      }
      st.dropped = Object.keys(dropTags);

      var outBytes = await doc.save({ useObjectStreams: true });
      st.outputBytes = outBytes.length;
      st.saved = Math.max(0, input.length - outBytes.length);
      if (outBytes.length >= input.length || !st.subset) {
        st.outputBytes = input.length; st.saved = 0;
        return { bytes: input, stats: st, unchanged: true };
      }
      return { bytes: outBytes, stats: st, unchanged: false };
    },

    /* 按目标体积（MB）切分：先用预测器估分做指数扩张 + 二分，
       落点再用真实保存核对（超了就回退、没满就再挤），保证每份真实体积达标 */
    async splitBySize(bytes, targetMB, opts) {
      opts = opts || {};
      var target = Math.max(0.1, targetMB) * 1024 * 1024;
      var src = await this.load(bytes, opts);
      var total = src.getPageCount();
      async function sizeOf(pages) {
        var d = await PT.pdf.buildFrom(src, pages.map(function (p) { return p - 1; }));
        var s = await d.save({ useObjectStreams: true });
        return s.length;
      }
      var model = await this.buildPredictor(bytes, opts);
      function probe(pages) { return model.usable ? model.est(pages) : sizeOf(pages); }
      var chunks = [], cur = 1;
      while (cur <= total) {
        PT.checkCancel();
        var hi = Math.min(total, cur);
        var lastOk = hi;
        // 指数扩张
        while (hi < total) {
          var next = Math.min(total, cur + (hi - cur + 1) * 2 - 1);
          var sz = await probe(PT.rangeToArray(cur, next));
          if (sz <= target) { hi = next; lastOk = next; } else break;
          if (next === hi) break;
        }
        // 若单页就超阈值，单独成文件
        if (lastOk === cur && (await sizeOf([cur])) > target) {
          chunks.push({ pages: [cur] }); cur++; continue;
        }
        // 二分收尾
        var lo = lastOk + 1, best = lastOk;
        while (lo <= hi) {
          PT.checkCancel();
          if (hi <= best) break;
          var mid = Math.floor((lo + hi) / 2);
          var s2 = await probe(PT.rangeToArray(cur, mid));
          if (s2 <= target) { best = mid; lo = mid + 1; } else hi = mid - 1;
        }
        // 落点真实核对：估计偏大就往回收，估计偏小就再挤几页
        var real = await sizeOf(PT.rangeToArray(cur, best));
        while (real > target && best > cur) {
          best--;
          real = await sizeOf(PT.rangeToArray(cur, best));
        }
        while (best < total) {
          var sNext = await sizeOf(PT.rangeToArray(cur, best + 1));
          if (sNext <= target) { best++; real = sNext; } else break;
        }
        chunks.push({ pages: PT.rangeToArray(cur, best) });
        cur = best + 1;
        if (opts.onProgress) opts.onProgress(cur, total);
      }
      return this.split(bytes, chunks, opts);
    },

    /* ---------- 元数据清洗：只动外壳，页面内容一字节不碰 ----------
       覆盖 /Info、XMP 流、附件、表单 XFA 副本、批注里的作者与时间；
       带数字签名的文件默认拒绝（清了签名必失效），除非 opts.force。 */
    async cleanMetadata(bytes, opts) {
      opts = opts || {};
      var L = lib();
      var doc = await this.load(bytes, opts);
      var ctx = doc.context;
      var NAME = function (n) { return L.PDFName.of(n); };
      var infoOn = opts.info !== false;
      var xmpOn = opts.xmp !== false;
      var filesOn = opts.attachments !== false;
      var annotOn = opts.annotAuthors !== false;
      var neutral = !!opts.neutral;
      var removed = [], kept = [], notes = [];
      var doomed = [];
      var cat = doc.catalog;

      function text(v) {
        var x = ctx.lookup(v);
        if (!x) x = v;
        if (x == null) return '';
        if (x.decodeText) return x.decodeText();
        if (typeof x.asString === 'function') return x.asString();
        return String(x);
      }
      function brief(s) {
        s = String(s == null ? '' : s).replace(/\s+/g, ' ');
        if (s.length > 36) s = s.slice(0, 36) + '…';
        return s;
      }
      function nameOfPdfDate(v) {
        var s = text(v);
        var m = /D:(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(s);
        return m ? m[1] + '-' + m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5] : brief(s);
      }

      /* --- 1. /Info：作者、标题、时间这些字典项 --- */
      var INFO_LABELS = {
        Title: '标题', Author: '作者', Subject: '主题', Keywords: '关键词',
        Creator: '创建程序', Producer: '生成程序', CreationDate: '创建时间', ModDate: '修改时间'
      };
      var infoRef = ctx.trailerInfo ? ctx.trailerInfo.Info : null;
      var infoDict = infoRef ? ctx.lookup(infoRef) : null;
      var infoEmptied = false;
      if (!infoDict || !infoDict.keys) {
        if (infoOn) notes.push('文档信息：这份 PDF 本来就没写');
      } else {
        var ikeys = infoDict.keys();
        for (var ii = 0; ii < ikeys.length; ii++) {
          var ik = String(ikeys[ii]), bare = ik.replace(/^\//, '');
          var label = INFO_LABELS[bare] || ('其它（' + bare + '）');
          var raw = bare === 'CreationDate' || bare === 'ModDate' ? nameOfPdfDate(infoDict.get(ikeys[ii])) : brief(text(infoDict.get(ikeys[ii])));
          if (!infoOn) { kept.push('文档信息 · ' + label); continue; }
          removed.push('文档信息 · ' + label + (raw ? '（原「' + raw + '）」' : ''));
          infoDict.delete(ikeys[ii]);
        }
        infoEmptied = !infoDict.keys().length;
      }
      if (infoOn && neutral) {
        /* 中性署名：不写「谁做的」，改成工具名，阅读器属性面板只显示本工具 */
        doc.setProducer('分页拆分工具');
        doc.setCreator('分页拆分工具');
        notes.push('文档信息已改成中性署名（生成程序／创建程序＝分页拆分工具）');
      } else if (infoOn && infoEmptied) {
        if (ctx.trailerInfo) ctx.trailerInfo.Info = undefined;
        doomed.push(infoRef);
      }

      /* --- 2. XMP 元数据流（catalog 的 /Metadata） --- */
      var xmpRef = cat.get(NAME('Metadata'));
      if (xmpRef == null) notes.push('XMP 元数据：没有');
      else if (!xmpOn) kept.push('XMP 元数据流');
      else {
        cat.delete(NAME('Metadata'));
        if (xmpRef instanceof L.PDFRef) doomed.push(xmpRef);
        removed.push('XMP 元数据流（ Adobe 记的那份文档履历）');
      }

      /* --- 3. 附件（名字树 /Names → /EmbeddedFiles → FileSpec → /EF 流） --- */
      function walkNameTree(node, depth) {
        if (!node || !node.get || depth > 8) return;
        var names = ctx.lookup(node.get(NAME('Names')));
        if (names && names.size) {
          for (var k = 1; k < names.size(); k += 2) {
            var entry = names.get(k);
            var spec = ctx.lookup(entry);
            if (entry instanceof L.PDFRef) doomed.push(entry);
            if (!spec || !spec.get) continue;
            var fn = spec.get(NAME('UF'));
            if (!(fn && fn.decodeText)) fn = spec.get(NAME('F'));
            fileNames.push(brief(text(fn)));
            var ef = ctx.lookup(spec.get(NAME('EF')));
            if (spec.get(NAME('EF')) instanceof L.PDFRef) doomed.push(spec.get(NAME('EF')));
            if (ef && ef.get) {
              ['F', 'UF', 'DOS', 'Mac', 'Source'].forEach(function (alt) {
                var r = ef.get(NAME(alt));
                if (r instanceof L.PDFRef) doomed.push(r);
              });
            }
          }
        }
        var kids = ctx.lookup(node.get(NAME('Kids')));
        if (kids && kids.size) {
          for (var j = 0; j < kids.size(); j++) {
            var kr = kids.get(j);
            if (kr instanceof L.PDFRef) doomed.push(kr);
            walkNameTree(ctx.lookup(kr), depth + 1);
          }
        }
      }
      var namesDict = ctx.lookup(cat.get(NAME('Names')));
      var efRef = namesDict && namesDict.get ? namesDict.get(NAME('EmbeddedFiles')) : null;
      var efDict = efRef ? ctx.lookup(efRef) : null;
      var fileNames = [];
      var doomedBefore = doomed.length;
      if (efDict) walkNameTree(efDict, 0);
      if (!fileNames.length) notes.push('附件：没有');
      else if (!filesOn) {
        /* 勾选保留附件时，刚记下的那串对象要退回，否则第 8 节会把它们删掉 */
        doomed.length = doomedBefore;
        kept.push('附件（' + fileNames.length + ' 个）');
      } else {
        namesDict.delete(NAME('EmbeddedFiles'));
        if (efRef instanceof L.PDFRef) doomed.push(efRef);
        for (var fi2 = 0; fi2 < fileNames.length; fi2++) removed.push('附件 · ' + fileNames[fi2]);
      }

      /* --- 4. 表单里的 XFA 副本（动态表单的原始 XML，常带作者与单位） --- */
      var acro = ctx.lookup(cat.get(NAME('AcroForm')));
      var xfaRef = acro && acro.get ? acro.get(NAME('XFA')) : null;
      if (xfaRef != null) {
        if (!filesOn) kept.push('表单 XFA 副本');
        else {
          acro.delete(NAME('XFA'));
          if (xfaRef instanceof L.PDFRef) doomed.push(xfaRef);
          removed.push('表单 XFA 副本（生成表单时留下的原始数据）');
        }
      }

      /* --- 5. 数字签名：清元数据必然让签名失效，默认拒绝 --- */
      var signed = false, sigFlags = acro && acro.get ? ctx.lookup(acro.get(NAME('SigFlags'))) : null;
      if (sigFlags && sigFlags.asNumber && sigFlags.asNumber() > 0) signed = true;
      var pages = doc.getPages();
      for (var pi = 0; pi < pages.length && !signed; pi++) {
        var an = pages[pi].node.Annots ? pages[pi].node.Annots() : null;
        if (!an || !an.size) continue;
        for (var ai = 0; ai < an.size(); ai++) {
          var ad = ctx.lookup(an.get(ai));
          if (!ad || !ad.get) continue;
          if (String(ctx.lookup(ad.get(NAME('FT'))) || ad.get(NAME('FT')) || '') === '/Sig') { signed = true; break; }
        }
      }
      if (signed && !opts.force) {
        throw new Error('这份 PDF 带数字签名：清掉元数据会让签名立刻失效。确认可以作废签名，再勾选「仍然清洗」。');
      }

      /* --- 6. 批注的作者与时间（正文文字保留，不删批注本身） ---
         表单域（有 /FT 或 /Subtype /Widget）要跳过：那里的 /T 是「字段名」不是作者，
         删了会把字段打断，签名框、输入框立刻失灵。 */
      var annotTouched = 0, fieldSkipped = 0;
      if (annotOn) {
        for (var p2 = 0; p2 < pages.length; p2++) {
          PT.checkCancel();
          var arr2 = pages[p2].node.Annots ? pages[p2].node.Annots() : null;
          if (!arr2 || !arr2.size) continue;
          for (var a2 = 0; a2 < arr2.size(); a2++) {
            var obj2 = ctx.lookup(arr2.get(a2));
            if (!obj2 || !obj2.get || !obj2.delete) continue;
            if (obj2.get(NAME('FT')) || String(ctx.lookup(obj2.get(NAME('Subtype'))) || obj2.get(NAME('Subtype')) || '') === '/Widget') { fieldSkipped++; continue; }
            var had = false;
            ['T', 'M', 'DU'].forEach(function (k) {
              if (obj2.has(NAME(k))) { obj2.delete(NAME(k)); had = true; }
            });
            if (had) annotTouched++;
          }
        }
        if (annotTouched) removed.push('批注的作者与时间（共 ' + annotTouched + ' 条，批注正文没动）');
        else notes.push('批注：没有可清的作者或时间');
        if (fieldSkipped) notes.push(fieldSkipped + ' 个表单域没动（它们的名称是字段名，删了表单就坏了）');
      } else {
        var annotAll = 0;
        for (var p3 = 0; p3 < pages.length; p3++) {
          var a3 = pages[p3].node.Annots ? pages[p3].node.Annots() : null;
          if (a3 && a3.size) annotAll += a3.size();
        }
        if (annotAll) kept.push(annotAll + ' 条批注的作者与时间');
      }

      /* --- 7. 增量更新历史：产物重写成一版，阅读器只看到最新版 --- */
      var input = bytesToU8(bytes);
      var revisions = countStartXref(input);
      if (revisions > 1) notes.push('原文件有 ' + revisions + ' 层增量更新，产物重写成了单独一版');

      /* --- 8. 断了入口还要把对象本体删掉，否则 pdf-lib 仍会把孤立对象写回文件 --- */
      var purged = 0, stranded = 0, orphans = 0;
      var doomedSet = {};
      for (var dz = 0; dz < doomed.length; dz++) {
        if (doomed[dz] instanceof L.PDFRef) doomedSet[refTag(doomed[dz])] = true;
      }
      var all = ctx.enumerateIndirectObjects();
      var live = {};
      for (var oi = 0; oi < all.length; oi++) {
        /* 被清对象自己指向的东西不算「还有人需要」 */
        if (doomedSet[refTag(all[oi][0])]) continue;
        markRefs(L, all[oi][1], live, 0);
      }
      [ctx.trailerInfo && ctx.trailerInfo.Root, ctx.trailerInfo && ctx.trailerInfo.ID,
       ctx.trailerInfo && ctx.trailerInfo.Info, ctx.trailerInfo && ctx.trailerInfo.Encrypt].forEach(function (v) {
        if (v instanceof L.PDFRef) live[refTag(v)] = true;
      });
      var seen = {};
      for (var di = 0; di < doomed.length; di++) {
        var ref = doomed[di];
        if (!(ref instanceof L.PDFRef)) continue;
        var tag = refTag(ref);
        if (seen[tag]) continue;
        seen[tag] = true;
        if (live[tag]) { stranded++; continue; }
        try { ctx.delete(ref); purged++; } catch (e) { stranded++; }
      }
      /* 剩下没人引用的对象（多半是增量更新的历史副本）。代数非 0 的住在对象流里，够不着，保守留着不数。 */
      var leftover = [];
      all = ctx.enumerateIndirectObjects();
      for (var lj = 0; lj < all.length; lj++) {
        var lref = all[lj][0];
        if (lref.generationNumber !== 0 || lref === ctx.trailerInfo.Encrypt) continue;
        if (!live[refTag(lref)]) leftover.push(lref);
      }
      orphans = leftover.length;
      if (opts.purgeOrphans) {
        for (var lk = 0; lk < leftover.length; lk++) {
          try { ctx.delete(leftover[lk]); purged++; } catch (e) { stranded++; }
        }
        if (orphans) removed.push('没被引用的历史对象 ' + orphans + ' 个（增量更新留下的旧副本）');
      } else if (orphans) {
        notes.push('文件里还有 ' + orphans + ' 个没人引用的对象（多是历史版本留下的），勾选「连历史对象一起清」才会删掉');
      }
      if (stranded) notes.push(stranded + ' 个对象还被别处引用，只断了入口、字节仍留在文件里');

      var pageCount = doc.getPageCount();
      var outBytes = await doc.save({ useObjectStreams: true });
      return {
        bytes: outBytes,
        removed: removed, kept: kept, notes: notes,
        signed: signed, neutral: neutral,
        pages: pageCount,
        revisions: revisions, purged: purged, stranded: stranded, orphans: orphans,
        inputBytes: input.length, outputBytes: outBytes.length,
        delta: input.length - outBytes.length
      };
    },

    /* ---------- 页面抹字：把命中的文字从内容流里真删掉，不是盖一层白 ----------
       定位办法：不靠 pdf.js 的文字块序号（实测对不上：Word 产物 13 段被 pdf.js 拆成 25 块，
       MuPDF 产物 pdf.js 一个块都给不出）。改成自己解——按内容流的执行顺序跟着 `/Fx 12 Tf` 认字体，
       用字体的 /ToUnicode 对照表（或 Adobe 的 UniXX-UTF16 直出编码）把每个字符串操作数解成文字，
       再把关键词按码位精确落到字节上。
       删除写法：把命中的那几个码位换成同长度的空白码位，字符串总字节数不变，版式不塌。
       读不出的字体一律跳过并如实报数——抹错字比不抹更糟，吹「已抹净」比抹错字更糟。 */
    /* 抹字三路可以合用：按关键词（opts.keywords）、按规律（opts.patterns，正则 / 同义词）、
       或按圈出来的块（opts.areas = [{page, disp:{x,y,w,h}, color}]，
       disp 是「这一页显示出来之后」的方框、原点在左上角、单位 pt，转成用户空间由引擎按 CropBox 与 /Rotate 来算）。
       圈块要求知道每条文字画在哪儿，所以只有带 areas 时才开文本状态跟踪，文字那两路一个字节都不受影响。 */
    async redact(bytes, opts) {
      opts = opts || {};
      var L = lib();
      var words = (opts.keywords || []).map(function (w) { return String(w == null ? '' : w).trim(); })
        .filter(function (w) { return w.length > 0; });
      /* 按规律抹：opts.patterns 里每条都是正则（不分大小写，「空白」不参与匹配，与关键词同一个口径）。
         同义词就用 alternation 写，例如 张三|张先生|老张。
         两条闸门：太长的、量词套量词的（(…+)+ 一类，能在几十个字上跑成指数）当场拒绝，
         不把「界面卡死」留给用户去发现。 */
      var patEnts = (opts.patterns || []).map(function (p) { return String(p == null ? '' : p).trim(); })
        .filter(function (p) { return p.length > 0; })
        .map(function (p) {
          if (p.length > 200) throw new Error('这条正则超过 200 个字了：' + p.slice(0, 24) + '…');
          if (/\([^()]*[+*][^()]*\)\s*(?:[+*]|\{\d+,\})/.test(p)) {
            throw new Error('这条正则里量词套量词（(…+)+ 一类），跑起来可能会卡死：' + p);
          }
          var re;
          try { re = new RegExp(p, 'gi'); } catch (e) { throw new Error('正则写得不对：' + p + '（' + ((e && e.message) || e) + '）'); }
          return { label: 're:' + p, re: re, test: new RegExp(p, 'i') };
        });
      var patLabels = patEnts.map(function (x) { return x.label; });
      var areas = [];
      (opts.areas || []).forEach(function (a) {
        if (!a || !a.disp) return;
        var pg = Number(a.page), d = a.disp;
        if (!isNum(pg) || pg < 1 || !isNum(d.x) || !isNum(d.y) || !isNum(d.w) || !isNum(d.h)) return;
        if (d.w <= 0 || d.h <= 0) return;
        var col = [0, 0, 0];
        if (a.color && a.color.length === 3) {
          for (var zc = 0; zc < 3; zc++) { var cv2 = Number(a.color[zc]); col[zc] = isNum(cv2) ? Math.max(0, Math.min(1, cv2)) : 0; }
        }
        areas.push({ page: Math.floor(pg), disp: d, color: col });
      });
      if (!words.length && !patEnts.length && !areas.length) throw new Error('要先填上需要抹掉的文字或规律，或者圈出一块要抹的地方');
      var areaMode = areas.length > 0;
      var areaRes = {
        rects: 0, runs: 0, codes: 0, blank: 0, noPos: 0, vert: 0, imgIn: 0,
        fill: 0, fillBehind: 0, noFill: 0, badBox: 0, approx: 0, blind: 0,
        pages: [], missedPages: [], left: 0
      };
      var doc = await this.load(bytes, opts);
      var ctx = doc.context;
      if (ctx.trailerInfo && ctx.trailerInfo.Encrypt && ctx.lookup(ctx.trailerInfo.Encrypt)) {
        throw new Error('这份 PDF 还带着口令，先解锁再抹字');
      }
      var input = bytesToU8(bytes);
      var pageNodes = doc.getPages();
      var total = pageNodes.length;
      var only = null;
      if (opts.pages && opts.pages !== 'all') {
        only = {};
        (opts.pages || []).forEach(function (p) { only[Number(p)] = true; });
      }
      /* 比对口径：空白一律不算，拉丁字母不分大小写，读不出的码位当成一个绝不会被匹配的占位符 */
      var SENT = '\u0001';
      function foldChar(c) { return (c >= 'A' && c <= 'Z') ? String.fromCharCode(c.charCodeAt(0) + 32) : c; }
      function hay(s) {
        var o = '';
        for (var i = 0; i < s.length; i++) { var c = s.charAt(i); if (!/\s/.test(c)) o += foldChar(c); }
        return o;
      }
      var nwords = words.map(hay);
      var hits = {}, perWord = {};
      words.forEach(function (w) { hits[w] = 0; perWord[w] = []; });
      patLabels.forEach(function (l) { hits[l] = 0; perWord[l] = []; });

      var slots = [];
      function addSlot(s) { slots.push(s); return slots.length - 1; }
      function slotIndexOf(obj) {
        for (var i = 0; i < slots.length; i++) if (slots[i].obj === obj) return i;
        return -1;
      }
      /* 每个流对象一份可改写的字节；同一个表单被多页 Do 也只有一份 */
      async function ensureSlot(obj) {
        var at = slotIndexOf(obj);
        if (at >= 0) return at;
        var raw = obj.contents ? obj.contents : new Uint8Array(0);
        var filt = obj.dict ? obj.dict.get(L.PDFName.of('Filter')) : null;
        if (filt) {
          var names = [];
          if (filt instanceof L.PDFArray) {
            for (var q = 0; q < filt.size(); q++) names.push(String(filt.get(q)).replace(/^\//, ''));
          } else names.push(String(filt).replace(/^\//, ''));
          if (names.length !== 1) return addSlot({ obj: obj, bytes: raw, flate: false, bad: '内容流叠了 ' + (names.join('+') || '空') + ' 层滤镜，这里不动' });
          if (names[0] !== 'FlateDecode') return addSlot({ obj: obj, bytes: raw, flate: false, bad: '内容流用的滤镜是 ' + names[0] + '，这里不动' });
          var inf = await inflateZlib(raw);
          if (!inf) return addSlot({ obj: obj, bytes: raw, flate: true, bad: '内容流解压失败' });
          return addSlot({ obj: obj, bytes: inf, flate: true, bad: null, dirty: false, splice: {}, pages: {} });
        }
        return addSlot({ obj: obj, bytes: raw, flate: false, bad: null, dirty: false, splice: {}, pages: {} });
      }

      var fontCache = [];
      async function fontOf(fdObj) {
        for (var i = 0; i < fontCache.length; i++) if (fontCache[i].obj === fdObj) return fontCache[i].info;
        var info = await fontDecode(L, ctx, fdObj);
        fontCache.push({ obj: fdObj, info: info });
        return info;
      }
      var widthCache = [];
      async function widthOf(fdObj) {
        for (var i = 0; i < widthCache.length; i++) if (widthCache[i].obj === fdObj) return widthCache[i].info;
        var info = await fontWidths(L, ctx, fdObj);
        widthCache.push({ obj: fdObj, info: info });
        return info;
      }

      var allOps = [];
      /* 扫一个流：状态机跟着 q/Q 存字体，遇到显示文字的操作数就登记成一条 op。
         stat 只在扫页面正文时传：记这页画了几张图片（含嵌套表单里的），用来认出「只有图没有字」的扫描页。
         pos 只在「圈一块抹」时传：一路跟 q/Q cm BT Tf Tm Td TD T* TL Tz Tc Tw 算每条文字画到哪儿；
         进了表单（Do）就带上该表单的摆放矩阵换一套 pos，所以画在模板里的字一样认得位置。 */
      async function walk(si, resDict, depth, path, out, unread, stat, pos) {
        var sl = slots[si];
        var u8 = sl.bytes;
        var lex = lexContent(u8);
        if (lex.bad) return lex.bad;
        var toks = lex.toks, pending = [], font = null, stack = [], i, j;
        var gst = pos ? [] : null;
        function nameBefore() {
          for (var k = pending.length - 1; k >= 0; k--) if (pending[k].t === 'name') return pending[k].v;
          return null;
        }
        function strBefore() {
          for (var k = pending.length - 1; k >= 0; k--) if (pending[k].t === 'str') return pending[k];
          return null;
        }
        function numsBefore(want) {
          var o = [];
          for (var k = 0; k < pending.length; k++) {
            if (pending[k].t === 'num') o.push(parseFloat(asciiSlice(u8, pending[k].a, pending[k].b)));
          }
          if (want != null && o.length < want) return null;
          return o;
        }
        /* TJ 的操作数是字符串与数字混排的数组：数字把笔往回推，要按顺序记下来才能定位每段字 */
        function tjItems() {
          var arr = [], openAt = -1;
          for (var k = 0; k < pending.length; k++) if (pending[k].t === 'open') { openAt = k; break; }
          if (openAt < 0) return arr;
          for (var m = openAt + 1; m < pending.length; m++) {
            var tk = pending[m];
            if (tk.t === 'close') break;
            if (tk.t === 'str') arr.push({ s: tk });
            else if (tk.t === 'num') arr.push({ n: parseFloat(asciiSlice(u8, tk.a, tk.b)) });
          }
          return arr;
        }
        function strsInArray() {
          var arr = [];
          for (var k = pending.length - 1; k >= 0; k--) {
            if (pending[k].t === 'open') {
              for (var m = k + 1; m < pending.length; m++) if (pending[m].t === 'str') arr.push(pending[m]);
              break;
            }
          }
          return arr;
        }
        function bump(why) { unread[why] = (unread[why] || 0) + 1; }
        function codeInt(raw, a, b) { var v = 0; for (var k = a; k < b; k++) v = v * 256 + raw[k]; return v; }
        /* 这一条文字的方框：文本空间里 [笔前偏移, 偏移 + 条宽] × [降部, 上伸部]，再乘 ctm × Tm 落到用户空间。
           起始边由 Tm/Td 定死所以不让；只有条尾会因读不出字宽表（按整 em 估）而估短，逐字往外让。
           四周同扩「一个字 + 条宽 10%」的旧写法会把手伸到圈外 25pt 的邻行，把不该抹的整行也抹掉。 */
        function runBox(off, codes, raw, fw) {
          var adv = 0, ks = pos.tz / 100;
          for (var k = 0; k < codes.length; k++) {
            adv += (widthOfCode(fw, codeInt(raw, codes[k].a, codes[k].b)) / 1000) * pos.fs + pos.tc + pos.tw;
          }
          adv *= ks;
          if (fw.wmode === 1) pos.agg.vert++;
          var side = pos.fs * 0.35;
          var end = fw.approx ? side + pos.fs * 0.5 * codes.length : side;
          var x0, x1, y0, y1;
          if (fw.wmode === 1) {
            x0 = -(fw.asc / 1000) * pos.fs - side; x1 = -(fw.desc / 1000) * pos.fs + side;
            y0 = -(off + adv) - end; y1 = -off;
          } else {
            x0 = off; x1 = off + adv + end;
            y0 = (fw.desc / 1000) * pos.fs - side; y1 = (fw.asc / 1000) * pos.fs + side;
          }
          var Mb = matMul(pos.ctm, pos.tm), pts = [matPoint(Mb, x0, y0), matPoint(Mb, x1, y0), matPoint(Mb, x0, y1), matPoint(Mb, x1, y1)];
          var xs = [pts[0][0], pts[1][0], pts[2][0], pts[3][0]], ys = [pts[0][1], pts[1][1], pts[2][1], pts[3][1]];
          return {
            x0: Math.min.apply(null, xs), x1: Math.max.apply(null, xs),
            y0: Math.min.apply(null, ys), y1: Math.max.apply(null, ys), adv: adv
          };
        }
        function addOp(tok, off) {
          var raw = operandBytes(u8, tok.a, tok.b);
          if (!raw) return '字符串操作数写法读不懂';
          if (!raw.length) return null;
          if (!font) { bump('显示文字之前没有设置字体'); return null; }
          /* 按关键词抹一定要读得出「写的是什么」；按圈块抹只要知道「画在哪儿」，整条删掉就行。
             所以字体读不出时，圈块这一路照样登记成一条：码位一律当成「有字，但说不出是什么」，
             删的时候整串换成 0 字节（写回会重排字节数，不保留版式），自查再扫就是一串空白。
             Type3 的字本身是一段绘图程序，换成 0 也不保证画不出来，仍旧只报数不动手。 */
          if (font.bad) {
            if (!pos || font.t3) { bump(font.bad); return null; }
            var bcl = font.cid ? 2 : 1;
            if (raw.length % bcl) { bump('这条文字的码位长度整不齐，圈块不动它'); return null; }
            var bop = { si: si, a: tok.a, b: tok.b, raw: raw, codes: [], mark: {}, blank: null, unknown: 0, blind: 1 };
            for (var ba = 0; ba < raw.length; ba += bcl) {
              var allZero = true;
              for (var bz = ba; bz < ba + bcl; bz++) if (raw[bz]) { allZero = false; break; }
              bop.codes.push({ a: ba, b: ba + bcl, s: allZero ? ' ' : SENT });
            }
            if (pos.fw && pos.fs) {
              bop.approx = pos.fw.approx ? 1 : 0;
              bop.box = runBox(off || 0, bop.codes, raw, pos.fw);
              var badv = bop.box.adv;
              pos.tm = matMul(pos.tm, pos.fw.wmode === 1 ? [1, 0, 0, 1, 0, -badv] : [1, 0, 0, 1, badv, 0]);
            } else pos.agg.noPos++;
            allOps.push(bop);
            out.push(allOps.length - 1);
            return null;
          }
          var op = { si: si, a: tok.a, b: tok.b, raw: raw, codes: [], mark: {}, blank: font.blank, unknown: 0 };
          var cl = font.codeLen, at = 0;
          while (at + cl <= raw.length) {
            var cb = raw.subarray(at, at + cl);
            var s;
            if (font.map) {
              var v = font.map[hexUp(cb)];
              if (v == null) { s = SENT; op.unknown++; } else s = v;
            } else s = u16be(cb);
            op.codes.push({ a: at, b: at + cl, s: s });
            at += cl;
          }
          if (at < raw.length) {
            op.codes.push({ a: at, b: raw.length, s: SENT });
            op.unknown++;
          }
          if (pos) {
            var fw = pos.fw;
            if (!fw || !pos.fs) { pos.agg.noPos++; }
            else {
              op.approx = fw.approx ? 1 : 0;
              op.box = runBox(off || 0, op.codes, raw, fw);
              var dv = op.box.adv;
              pos.tm = matMul(pos.tm, fw.wmode === 1 ? [1, 0, 0, 1, 0, -dv] : [1, 0, 0, 1, dv, 0]);
            }
          }
          allOps.push(op);
          out.push(allOps.length - 1);
          return null;
        }
        for (i = 0; i < toks.length; i++) {
          var t = toks[i];
          if (t.t !== 'op') { pending.push(t); continue; }
          var opv = t.v;
          if (pos && opv !== 'Tf' && opv !== 'q' && opv !== 'Q' && opv !== 'Do') {
            if (opv === 'BT') { pos.tm = [1, 0, 0, 1, 0, 0]; pos.tlm = [1, 0, 0, 1, 0, 0]; pos.tl = 0; pending = []; }
            else if (opv === 'Tm') { var m6 = numsBefore(6); if (m6) { pos.tm = m6.slice(0, 6); pos.tlm = m6.slice(0, 6); } pending = []; }
            else if (opv === 'cm') { var c6 = numsBefore(6); if (c6) pos.ctm = matMul(pos.ctm, c6.slice(0, 6)); pending = []; }
            else if (opv === 'Td') {
              /* 移位量是「文本空间」里的数，要先移再乘旧的 Tlm（有些生成器把字号塞进 Tm、再用大号 Td 定位，顺序反了就飘到页外） */
              var d2 = numsBefore(2);
              if (d2) { pos.tlm = matMul(pos.tlm, [1, 0, 0, 1, d2[0], d2[1]]); pos.tm = pos.tlm.slice(0); }
              pending = [];
            } else if (opv === 'TD') {
              var d3 = numsBefore(2);
              if (d3) { pos.tl = -d3[1]; pos.tlm = matMul(pos.tlm, [1, 0, 0, 1, d3[0], d3[1]]); pos.tm = pos.tlm.slice(0); }
              pending = [];
            } else if (opv === 'T*') { pos.tlm = matMul(pos.tlm, [1, 0, 0, 1, 0, -pos.tl]); pos.tm = pos.tlm.slice(0); pending = []; }
            else if (opv === 'TL') { var lv = numsBefore(1); if (lv) pos.tl = lv[0]; pending = []; }
            else if (opv === 'Tz') { var zv = numsBefore(1); if (zv) pos.tz = Math.max(1, Math.min(1000, zv[0])); pending = []; }
            else if (opv === 'Tc') { var cv = numsBefore(1); if (cv) pos.tc = cv[0]; pending = []; }
            else if (opv === 'Tw') { var wv = numsBefore(1); if (wv) pos.tw = wv[0]; pending = []; }
          }
          if (opv === 'Tf') {
            var nm = nameBefore();
            var szv = pos ? numsBefore(1) : null;
            pending = [];
            var fd = null;
            if (resDict && resDict.lookup && nm) {
              var fdx = resDict.lookup(L.PDFName.of('Font'));
              fdx = fdx instanceof L.PDFRef ? ctx.lookup(fdx) : fdx;
              fd = fdx && fdx.lookup ? fdx.lookup(L.PDFName.of(nm)) : null;
              fd = fd instanceof L.PDFRef ? ctx.lookup(fd) : fd;
            }
            font = fd ? await fontOf(fd) : { bad: '资源里找不到字体 /' + (nm || '?') };
            if (pos) {
              pos.fs = szv && isNum(szv[0]) && szv[0] > 0 ? szv[0] : 0;
              pos.fw = fd ? await widthOf(fd) : null;
            }
            continue;
          }
          if (opv === 'q') {
            stack.push(font);
            if (pos) gst.push({ ctm: pos.ctm, tm: pos.tm, tlm: pos.tlm, tl: pos.tl, fs: pos.fs, tz: pos.tz, tc: pos.tc, tw: pos.tw, fw: pos.fw });
            pending = []; continue;
          }
          if (opv === 'Q') {
            if (stack.length) font = stack.pop();
            if (pos && gst.length) {
              var gv = gst.pop();
              pos.ctm = gv.ctm; pos.tm = gv.tm; pos.tlm = gv.tlm; pos.tl = gv.tl;
              pos.fs = gv.fs; pos.tz = gv.tz; pos.tc = gv.tc; pos.tw = gv.tw; pos.fw = gv.fw;
            }
            pending = []; continue;
          }
          if (opv === 'Tj' || opv === "'" || opv === '"') {
            var s1 = strBefore();
            pending = [];
            if (!s1) return '有 ' + opv + ' 但前面没有字符串';
            if (pos && (opv === "'" || opv === '"')) { pos.tlm = matMul([1, 0, 0, 1, 0, -pos.tl], pos.tlm); pos.tm = pos.tlm.slice(0); }
            var e1 = pos ? addOp(s1, 0) : addOp(s1);
            if (e1) return e1;
            continue;
          }
          if (opv === 'TJ') {
            if (pos) {
              var items = tjItems();
              pending = [];
              if (!items.length) return '有 TJ 但操作数不是字符串数组';
              var kx = 0;
              for (j = 0; j < items.length; j++) {
                if (items[j].n != null) { kx -= (items[j].n / 1000) * pos.fs * (pos.tz / 100); continue; }
                var e9 = addOp(items[j].s, kx);
                if (e9) return e9;
              }
            } else {
              var arr = strsInArray();
              pending = [];
              if (!arr.length) return '有 TJ 但操作数不是字符串数组';
              for (j = 0; j < arr.length; j++) { var e2 = addOp(arr[j]); if (e2) return e2; }
            }
            continue;
          }
          if (opv === 'Do') {
            var nm2 = nameBefore();
            pending = [];
            if (!nm2) continue;
            var xo = resDict && resDict.lookup ? resDict.lookup(L.PDFName.of('XObject')) : null;
            xo = xo instanceof L.PDFRef ? ctx.lookup(xo) : xo;
            if (!xo || !xo.lookup) continue;
            var target = xo.lookup(L.PDFName.of(nm2));
            target = target instanceof L.PDFRef ? ctx.lookup(target) : target;
            if (!(target instanceof L.PDFStream)) continue;
            var st2 = target.dict ? target.dict.get(L.PDFName.of('Subtype')) : null;
            var stS = String(st2);
            if (stS === '/Image') {
              if (stat) stat.images++;
              if (pos) {
                var u1 = matPoint(pos.ctm, 0, 0), u2 = matPoint(pos.ctm, 1, 1);
                var ib = { x0: Math.min(u1[0], u2[0]), x1: Math.max(u1[0], u2[0]), y0: Math.min(u1[1], u2[1]), y1: Math.max(u1[1], u2[1]) };
                if (hitAny(ib, pos.rects)) pos.agg.imgIn++;
              }
              continue;
            }
            if (stS !== '/Form') continue;
            if (depth >= 8) return '表单嵌套超过 8 层';
            var tag = target.ref ? String(target.ref) : ('emb' + nm2);
            if (path.indexOf(tag) >= 0) return '表单互相引用，成环了';
            var subRes = target.dict.get(L.PDFName.of('Resources'));
            subRes = subRes instanceof L.PDFRef ? ctx.lookup(subRes) : subRes;
            var use = (subRes && subRes.lookup) ? subRes : resDict;
            var si2 = await ensureSlot(target);
            if (slots[si2].bad) { bump(slots[si2].bad); continue; }
            var subPos = null;
            if (pos) {
              /* 表单里只再乘一层 /Matrix，BBox 不参与坐标换算：本机两套读数（预览用的 pdf.js、
                 校验用的 MuPDF）实测都把 /Matrix 直接乘在 ctm 上、BBox 仅当裁剪框；
                 照「BBox 归一到单位方块」的写法换算，正文里 1 倍摆放的表单会被缩成 1/宽 1/高。 */
              var inCtm = pos.ctm;
              var mxd = derefObj(L, ctx, target.dict.get(L.PDFName.of('Matrix')));
              if (mxd && typeof mxd.size === 'function' && mxd.size() === 6) {
                var mvs = [];
                for (var mi = 0; mi < 6; mi++) mvs.push(numAt(L, ctx, mxd.get(mi)));
                if (mvs.every(isNum)) inCtm = matMul(inCtm, mvs);
              }
              subPos = newPo(inCtm, pos.rects, pos.agg);
            }
            var e3 = await walk(si2, use, depth + 1, path.concat([tag]), out, unread, stat, subPos);
            if (e3) return e3;
            continue;
          }
          pending = [];
        }
        return null;
      }

      function streamsOf(node) {
        var conts = node.Contents ? node.Contents() : null;
        var list = [];
        if (conts instanceof L.PDFArray) {
          for (var ci = 0; ci < conts.size(); ci++) {
            var co = ctx.lookup(conts.get(ci));
            if (co instanceof L.PDFStream) list.push(co);
          }
        } else if (conts instanceof L.PDFStream) list.push(conts);
        else if (conts) { var co2 = ctx.lookup(conts); if (co2 instanceof L.PDFStream) list.push(co2); }
        return list;
      }

      var removed = [], skipped = [], unreadable = [], shared = [];
      /* 「只有图片、没有文字操作」的页：图里印着的字抹不到，得让界面明说 */
      var imgOnly = [];
      var markedTotal = 0;
      /* 正文之外还有一层：批注正文、表单填写值、书签标题，以及把它们的字画出来的出现流。
         这层默认一起扫（opts.hidden === false 才关），因为「页面上看不见的同一个字还留着」不算抹干净。 */
      var wantHidden = opts.hidden !== false && (words.length + patEnts.length) > 0;
      var hid = { annots: 0, apStreams: 0, apScanned: 0, cleared: 0, noPage: 0, skipped: {} };
      var hiddenCleared = [];
      function hidSkip(r) { hid.skipped[r] = (hid.skipped[r] || 0) + 1; }
      var apDone = {};
      function listItems(v) {
        if (!v || typeof v.size !== 'function') return [];
        var o = [];
        for (var i = 0; i < v.size(); i++) o.push(v.get(i));
        return o;
      }
      var rootDict = derefObj(L, ctx, ctx.trailerInfo && ctx.trailerInfo.Root);
      var acroDict = rootDict ? derefObj(L, ctx, dictGet(L, rootDict, 'AcroForm')) : null;
      var acroDR = acroDict ? derefObj(L, ctx, dictGet(L, acroDict, 'DR')) : null;
      var pageNo = [];
      for (var pn = 0; pn < pageNodes.length; pn++) pageNo.push(pageNodes[pn].node);
      function pageIndexOfDict(d) { return d ? pageNo.indexOf(d) + 1 : 0; }
      function strVal(v) {
        v = derefObj(L, ctx, v);
        if (!(v instanceof L.PDFString || v instanceof L.PDFHexString)) return null;
        try { return v.decodeText ? v.decodeText() : null; } catch (e) { return null; }
      }
      function blankStr() { return L.PDFHexString.fromText(''); }
      function matchWord(text) {
        var f = hay(text || '');
        if (!f) return null;
        for (var wi = 0; wi < nwords.length; wi++) if (nwords[wi] && f.indexOf(nwords[wi]) >= 0) return words[wi];
        var raw = String(text || '').replace(/\s+/g, '');
        for (var pi = 0; pi < patEnts.length; pi++) {
          patEnts[pi].test.lastIndex = 0;
          if (patEnts[pi].test.test(raw)) return patEnts[pi].label;
        }
        return null;
      }
      function noteClear(hw, text, kind, page) {
        hits[hw]++;
        hid.cleared++;
        perWord[hw].push({ page: page || 0, text: String(text).slice(0, 40), where: kind });
        hiddenCleared.push({ page: page || 0, kind: kind, text: String(text).slice(0, 40) });
      }
      /* 整个字符串换成空的：这些字段不参与排版，不必像正文那样保宽度 */
      function clearKey(holder, name, kind, page) {
        var d = (holder && holder.dict) ? holder.dict : holder;
        if (!d || typeof d.set !== 'function') return;
        var t = strVal(dictGet(L, holder, name));
        if (!t) return;
        var hw = matchWord(t);
        if (!hw) return;
        try { d.set(L.PDFName.of(name), blankStr()); } catch (e) { hidSkip('这处字典改不动'); return; }
        noteClear(hw, t, kind, page);
      }
      function clearArray(holder, name, kind, page) {
        var arr = derefObj(L, ctx, dictGet(L, holder, name));
        if (!arr || typeof arr.size !== 'function' || typeof arr.set !== 'function') return;
        for (var i = 0; i < arr.size(); i++) {
          var t = strVal(arr.get(i));
          if (!t) continue;
          var hw = matchWord(t);
          if (!hw) continue;
          try { arr.set(i, blankStr()); } catch (e) { hidSkip('选项列表改不动'); return; }
          noteClear(hw, t, kind, page);
        }
      }
      /* 只问「这处有没有藏着要抹的字」，不动手——归不到页的对象要先确认它真有话可说，
         否则「N 处没动」会把一堆本来干净的字段/书签也数进去。 */
      function holdsMark(holder, names, arrNames) {
        var d = (holder && holder.dict) ? holder.dict : holder;
        if (!d || typeof d.get !== 'function') return false;
        for (var i = 0; i < names.length; i++) {
          var t = strVal(dictGet(L, holder, names[i]));
          if (t && matchWord(t)) return true;
        }
        for (var j = 0; j < (arrNames || []).length; j++) {
          var arr = derefObj(L, ctx, dictGet(L, holder, arrNames[j]));
          if (!arr || typeof arr.size !== 'function') continue;
          for (var k = 0; k < arr.size(); k++) {
            var tv = strVal(arr.get(k));
            if (tv && matchWord(tv)) return true;
          }
        }
        return false;
      }

      /* 用户空间（点、原点在 MediaBox 左下角）的两个方框是否搭界；rect 用 {x0,y0,x1,y1} */
      function hitAny(b, rects) {
        for (var i = 0; i < rects.length; i++) {
          var r = rects[i];
          if (b.x0 < r.x1 && b.x1 > r.x0 && b.y0 < r.y1 && b.y1 > r.y0) return r;
        }
        return null;
      }
      function newPo(ctm, rects, agg) {
        return { ctm: ctm, tm: [1, 0, 0, 1, 0, 0], tlm: [1, 0, 0, 1, 0, 0], tl: 0, fs: 0, tz: 100, tc: 0, tw: 0, fw: null, rects: rects, agg: agg };
      }
      /* 界面量的是「这一页显示出来之后」的方框（原点在左上角、y 向下），
         先按 /Rotate 换算成显示框的左下角原点，再走盖章那一份 dispRectToUser。 */
      function areaToUser(page, d) {
        var m = visibleWH(page);
        var rot = (((page.getRotation().angle || 0) % 360) + 360) % 360;
        var Dw = (rot % 180) ? m.H : m.W, Dh = (rot % 180) ? m.W : m.H;
        if (!isNum(Dw) || !isNum(Dh) || Dw <= 0 || Dh <= 0) return null;
        var ax = Math.max(0, d.x), ay = Math.max(0, Dh - (d.y + d.h));
        var w = Math.min(d.w, Dw - ax), h = Math.min(d.h, Dh - ay);
        if (w <= 0 || h <= 0) return null;
        return dispRectToUser(m, rot, ax, ay, w, h);
      }
      function fillOpsText(r, color) {
        var n2 = function (v) { return (Math.round(v * 100) / 100).toFixed(2); };
        return 'q ' + n2(color[0]) + ' ' + n2(color[1]) + ' ' + n2(color[2]) + ' rg ' +
          n2(r.x0) + ' ' + n2(r.y0) + ' ' + n2(r.x1 - r.x0) + ' ' + n2(r.y1 - r.y0) + ' re f Q';
      }
      /* 黑块要盖在这一页最后一段内容之后才盖得住；解压不出明文的那几段不能追加，往后挪一段并如实记 */
      function pickFillSlot(list) {
        for (var li2 = list.length - 1; li2 >= 0; li2--) {
          for (var s2 = 0; s2 < slots.length; s2++) {
            if (slots[s2].obj === list[li2] && !slots[s2].bad) return { si: s2, last: li2 === list.length - 1 };
          }
        }
        return null;
      }
      var scannedPages = {};

      for (var p = 1; p <= total; p++) {
        PT.checkCancel();
        if (only && !only[p]) continue;
        scannedPages[p] = 1;
        var node = pageNodes[p - 1].node;
        var list = streamsOf(node);
        if (!list.length) { skipped.push({ page: p, why: '这页没有内容流' }); continue; }
        var res = resourcesOf(L, ctx, node);
        var out = [], unread = {}, bad = null, stat = { images: 0 };
        var rectsP = null, pos = null;
        if (areaMode) {
          rectsP = [];
          for (var ar = 0; ar < areas.length; ar++) {
            if (areas[ar].page !== p) continue;
            var ur = areaToUser(pageNodes[p - 1], areas[ar].disp);
            if (!ur) { areaRes.badBox++; continue; }
            rectsP.push({ x0: ur.x, y0: ur.y, x1: ur.x + ur.width, y1: ur.y + ur.height, color: areas[ar].color });
          }
          if (rectsP.length) { areaRes.rects += rectsP.length; pos = newPo([1, 0, 0, 1, 0, 0], rectsP, areaRes); }
        }
        for (var li = 0; li < list.length; li++) {
          var si3 = await ensureSlot(list[li]);
          if (slots[si3].bad) { unread[slots[si3].bad] = (unread[slots[si3].bad] || 0) + 1; continue; }
          var e = await walk(si3, res, 0, [String(list[li].ref || 'p' + p + 's' + li)], out, unread, stat, pos);
          if (e) { bad = e; break; }
        }
        if (bad) { skipped.push({ page: p, why: bad }); continue; }
        var bodyOps = out.length;
        /* 圈块这一路整条删（不做半截切，切不齐反而留半个字），删出来的位置再盖一块实心色。
           已经抹成空白的条要跳过：不然自查那一遍会把「空白」读成「还剩字」，永远报没干净。 */
        if (pos) {
          var runsHere = 0, codesHere = 0;
          for (var oiA = 0; oiA < bodyOps; oiA++) {
            var opB = allOps[out[oiA]];
            if (!opB.box) continue;
            var rr = hitAny(opB.box, rectsP);
            if (!rr) continue;
            var txtA = '';
            for (var cA = 0; cA < opB.codes.length; cA++) txtA += opB.codes[cA].s;
            if (!/\S/.test(txtA)) { areaRes.blank++; continue; }
            var nA = 0;
            for (var cB = 0; cB < opB.codes.length; cB++) {
              if (opB.mark[cB]) continue;
              opB.mark[cB] = 1; nA++;
              slots[opB.si].dirty = true;
              slots[opB.si].pages[p] = 1;
            }
            if (nA) {
              runsHere++; codesHere += nA; markedTotal += nA;
              areaRes.runs++; areaRes.codes += nA;
              if (opB.blind) areaRes.blind++;
              /* 「位置靠估」只数真被圈到的行：整页每一行的字宽表都数一遍，会报出比抹掉的行数还大的数，
                 看着像出了大事，其实那些行压根在圈外。 */
              if (opB.approx) areaRes.approx++;
            }
          }
          var fs1 = pickFillSlot(list);
          if (fs1) {
            if (!fs1.last) areaRes.fillBehind++;
            if (!slots[fs1.si].fill) slots[fs1.si].fill = [];
            for (var rB = 0; rB < rectsP.length; rB++) {
              slots[fs1.si].fill.push(fillOpsText(rectsP[rB], rectsP[rB].color));
              areaRes.fill++;
            }
            slots[fs1.si].dirty = true;
            slots[fs1.si].pages[p] = 1;
          } else areaRes.noFill++;
          if (runsHere) {
            removed.push({ page: p, count: codesHere, text: '圈掉的 ' + runsHere + ' 条、' + codesHere + ' 个字' });
            areaRes.pages.push({ page: p, runs: runsHere, codes: codesHere });
          }
        }
        /* 这页挂着的批注与控件：出现流按正文同一套路扫（字画在那里），字典里的字符串单独抹 */
        if (wantHidden) {
          var anArr = node.Annots ? node.Annots() : null;
          for (var ai = 0; anArr && ai < anArr.size(); ai++) {
            var ad = derefObj(L, ctx, anArr.get(ai));
            if (!ad || typeof ad.get !== 'function') continue;
            hid.annots++;
            clearKey(ad, 'Contents', '批注正文', p);
            clearKey(ad, 'Subj', '批注主题', p);
            clearKey(ad, 'TU', '批注提示', p);
            clearKey(ad, 'V', '表单填写值', p);
            clearKey(ad, 'DV', '表单默认值', p);
            clearArray(ad, 'Opt', '表单选项', p);
            var apDict = derefObj(L, ctx, dictGet(L, ad, 'AP'));
            if (!apDict || typeof apDict.keys !== 'function') continue;
            var apStates = apDict.keys();
            for (var asi = 0; asi < apStates.length; asi++) {
              var state = derefObj(L, ctx, apDict.get(apStates[asi]));
              if (!state) continue;
              var cand = state instanceof L.PDFDict
                ? state.keys().map(function (k) { return state.get(k); })
                : [state];
              for (var ci = 0; ci < cand.length; ci++) {
                var apStream = derefObj(L, ctx, cand[ci]);
                if (!(apStream instanceof L.PDFStream) || !apStream.contents) continue;
                hid.apStreams++;
                var siA = await ensureSlot(apStream);
                if (slots[siA].bad) { unread[slots[siA].bad] = (unread[slots[siA].bad] || 0) + 1; continue; }
                if (apDone[siA]) continue;
                apDone[siA] = 1;
                var sRes = derefObj(L, ctx, apStream.dict && apStream.dict.get(L.PDFName.of('Resources')));
                var useRes = (sRes && sRes.lookup) ? sRes : ((acroDR && acroDR.lookup) ? acroDR : res);
                var eA = await walk(siA, useRes, 1, ['ap' + p + 'a' + asi + 's' + ci], out, unread, null);
                if (eA) { unread['批注的出现流读不出（' + eA + '）'] = (unread['批注的出现流读不出（' + eA + '）'] || 0) + 1; continue; }
                hid.apScanned++;
              }
            }
          }
        }
        /* 这一页正文里一个显示文字的操作都没有、却画了图片：图里印着的字文字层读不到，
           抹不到也认不出。记下来让界面明说，别混在「没找到」里当成已经干净。 */
        if (!bodyOps && stat.images) imgOnly.push({ page: p, images: stat.images });
        var blind = 0, owner = [], joined = '', raw = '';
        for (var oi = 0; oi < out.length; oi++) {
          var op0 = allOps[out[oi]];
          if (op0.unknown) blind += op0.unknown;
          for (var ci2 = 0; ci2 < op0.codes.length; ci2++) {
            var txt = op0.codes[ci2].s;
            for (var z = 0; z < txt.length; z++) {
              var chr = txt.charAt(z);
              if (/\s/.test(chr)) continue;
              joined += foldChar(chr);
              raw += chr;
              owner.push({ oi: out[oi], ci: ci2 });
            }
          }
        }
        var snaps = [], markedHere = 0;
        /* 两条路的命中落到同一处：按码位标脏、条数按「命中项」记，正则以 re: 开头做 key */
        function markSpan(from, to, label) {
          for (var x2 = from; x2 < to; x2++) {
            var ow = owner[x2], opx = allOps[ow.oi];
            if (!opx.mark[ow.ci]) {
              opx.mark[ow.ci] = 1;
              markedHere++;
              slots[opx.si].dirty = true;
              slots[opx.si].pages[p] = 1;
            }
          }
          hits[label]++;
          snaps.push(joined.slice(from, to));
          perWord[label].push({ page: p, text: joined.slice(from, to).slice(0, 40) });
        }
        for (var wi = 0; wi < nwords.length; wi++) {
          var w = nwords[wi];
          if (!w) continue;
          var from = 0, at2;
          while ((at2 = joined.indexOf(w, from)) >= 0) {
            from = at2 + w.length;
            markSpan(at2, from, words[wi]);
          }
        }
        /* 正则跑在「原样字」上（不分大小写由 i 旗子管），空白与关键词那路一样不算字；
           跨过读不出的占位符（SENT）的命中一律跳过——那种字根本不知道是什么，不能盲抹。 */
        for (var pz = 0; pz < patEnts.length; pz++) {
          var pe = patEnts[pz], m;
          pe.re.lastIndex = 0;
          while ((m = pe.re.exec(raw))) {
            if (!m[0]) { pe.re.lastIndex++; continue; }
            var mFrom = m.index, mTo = mFrom + m[0].length;
            if (raw.slice(mFrom, mTo).indexOf(SENT) >= 0) continue;
            markSpan(mFrom, mTo, pe.label);
          }
        }
        if (markedHere) {
          markedTotal += markedHere;
          removed.push({ page: p, count: markedHere, text: snaps.slice(0, 4).join(' / ') + (snaps.length > 4 ? ' / 等 ' + snaps.length + ' 处' : '') });
        }
        var why = Object.keys(unread), cnt = 0;
        why.forEach(function (k) { cnt += unread[k]; });
        if (cnt || blind) {
          unreadable.push({
            page: p, count: cnt + blind,
            why: (why.length ? why.slice(0, 2).join('；') + (why.length > 2 ? '；等 ' + why.length + ' 类字体' : '') : '') +
              (blind ? (why.length ? '；另外 ' + blind + ' 个码位不在对照表里' : '有 ' + blind + ' 个码位不在对照表里') : '')
          });
        }
      }

      var touched = 0;
      for (var si4 = 0; si4 < slots.length; si4++) {
        var sl4 = slots[si4];
        if (!sl4.dirty) continue;
        var pagesHit = Object.keys(sl4.pages).map(Number);
        if (pagesHit.length > 1) shared.push({ pages: pagesHit, why: '这几页共用同一段模板，抹掉的地方每页都生效' });
        var edits = [];
        var fillTxt = sl4.fill && sl4.fill.length ? asciiToU8('\n' + sl4.fill.join('\n') + '\n') : null;
        for (var oi3 = 0; oi3 < allOps.length; oi3++) {
          var op3 = allOps[oi3];
          if (op3.si !== si4 || !Object.keys(op3.mark).length) continue;
          var parts = [], pos = 0, c3;
          for (c3 = 0; c3 < op3.codes.length; c3++) {
            if (!op3.mark[c3]) continue;
            var cd = op3.codes[c3];
            parts.push(op3.raw.subarray(pos, cd.a));
            var bk = op3.blank && op3.blank.length === cd.b - cd.a ? op3.blank : new Uint8Array(cd.b - cd.a);
            parts.push(bk);
            pos = cd.b;
          }
          parts.push(op3.raw.subarray(pos));
          var body3 = catU8(parts);
          edits.push({ a: op3.a, b: op3.b, txt: asciiToU8('<' + hexUp(body3) + '>') });
        }
        if (!edits.length && !fillTxt) continue;
        edits.sort(function (a, b) { return b.a - a.a; });
        var all = [], end2 = sl4.bytes.length;
        for (var ei = 0; ei < edits.length; ei++) {
          var ed = edits[ei];
          if (ed.b > end2) continue;
          all.push(sl4.bytes.subarray(ed.b, end2));
          all.push(ed.txt);
          end2 = ed.a;
        }
        all.push(sl4.bytes.subarray(0, end2));
        var rev = [];
        for (var ri = all.length - 1; ri >= 0; ri--) rev.push(all[ri]);
        var merged = fillTxt ? catU8([catU8(rev), fillTxt]) : catU8(rev);
        var filt3 = sl4.flate ? await deflateZlib(merged) : null;
        var keepRaw = sl4.flate && !filt3;
        sl4.obj.contents = filt3 || merged;
        sl4.obj.dict.set(L.PDFName.of('Length'), L.PDFNumber.of((filt3 || merged).length));
        if (keepRaw) {
          try {
            sl4.obj.dict.delete(L.PDFName.of('Filter'));
            sl4.obj.dict.delete(L.PDFName.of('DecodeParms'));
          } catch (er) { /* 删不掉就保持原样：字节已是解压后的明文，Length 已改对 */ }
        }
        touched++;
      }

      /* 表单字段树与书签：它们不挂在任何一页的内容流里，值与标题得单独抹；
         没写 /P 的字段与书签归不到页，只在全份抹的时候动，勾了页范围就如实数出来不动 */
      if (wantHidden && acroDict) {
        if (dictGet(L, acroDict, 'XFA')) hidSkip('有 XFA 副本：同一份值还在那段 XML 里，得靠「清洗隐私」那一步删它');
        var seenField = new WeakSet();
        (function walkFields(list, depth) {
          for (var fi = 0; fi < list.length; fi++) {
            var f = derefObj(L, ctx, list[fi]);
            if (!f || typeof f.get !== 'function' || seenField.has(f)) continue;
            seenField.add(f);
            if (depth > 12) { hidSkip('表单层级超过 12 层，下面的字段没扫'); break; }
            var fpg = pageIndexOfDict(derefObj(L, ctx, dictGet(L, f, 'P')));
            if (!fpg) {
              /* 值挂在父字段上、页面挂在子控件上，是表单的常态：跟着子控件找页 */
              var kids = listItems(derefObj(L, ctx, dictGet(L, f, 'Kids')));
              for (var ki = 0; !fpg && ki < kids.length; ki++) {
                var kd = derefObj(L, ctx, kids[ki]);
                fpg = pageIndexOfDict(kd ? derefObj(L, ctx, dictGet(L, kd, 'P')) : null);
              }
            }
            if (only && !fpg) { if (holdsMark(f, ['V', 'DV', 'TU'], ['Opt'])) hid.noPage++; continue; }
            if (only && !only[fpg]) continue;
            if (String(dictGet(L, f, 'FT') || '') === '/Sig') { hidSkip('签名字段的值不动：抹了签名就作废'); continue; }
            clearKey(f, 'V', '表单填写值', fpg);
            clearKey(f, 'DV', '表单默认值', fpg);
            clearKey(f, 'TU', '表单名称', fpg);
            clearArray(f, 'Opt', '表单选项', fpg);
            walkFields(listItems(derefObj(L, ctx, dictGet(L, f, 'Kids'))), depth + 1);
          }
        })(listItems(derefObj(L, ctx, dictGet(L, acroDict, 'Fields'))), 0);
      }
      if (wantHidden && rootDict) {
        var olRoot = derefObj(L, ctx, dictGet(L, rootDict, 'Outlines'));
        var olFirst = olRoot && typeof olRoot.get === 'function' ? olRoot.get(L.PDFName.of('First')) : null;
        var olStack = olFirst ? [olFirst] : [];
        var seenOl = new WeakSet(), olSteps = 0;
        while (olStack.length && olSteps++ < 20000) {
          var it = derefObj(L, ctx, olStack.pop());
          if (!it || typeof it.get !== 'function' || seenOl.has(it)) continue;
          seenOl.add(it);
          var opg = pageIndexOfDict(derefObj(L, ctx, dictGet(L, it, 'P')));
          if (!only || (opg && only[opg])) clearKey(it, 'Title', '书签标题', opg);
          else if (!opg && holdsMark(it, ['Title'], [])) hid.noPage++;
          var kidFirst = dictGet(L, it, 'First');
          if (kidFirst) olStack.push(kidFirst);
          var nextSib = dictGet(L, it, 'Next');
          if (nextSib) olStack.push(nextSib);
        }
      }

      var hitsTotal = 0;
      words.forEach(function (w) { hitsTotal += hits[w]; });
      patLabels.forEach(function (l) { hitsTotal += hits[l]; });
      var outBytes = opts.dryRun ? null : await doc.save({ useObjectStreams: true });
      /* 命中的字抹掉之后，剩下的字可能正好拼成新的命中（抹掉中间那段，两头接上了）。
         所以拿产物再自查一遍，还有就接着抹，最多三轮；每轮的数目都如实带回去。 */
      var verify = { checked: false, rounds: 1, left: 0, extra: 0 };
      if (!opts.dryRun && opts.verify !== false && markedTotal && (words.length || patEnts.length)) {
        var cur = outBytes;
        verify.checked = true;
        for (var vd = 0; vd < 3; vd++) {
          var probe = await this.redact(cur, { keywords: words, patterns: opts.patterns, pages: opts.pages, hidden: wantHidden, dryRun: true });
          verify.left = probe.hitsTotal;
          if (!probe.hitsTotal) break;
          var more = await this.redact(cur, { keywords: words, patterns: opts.patterns, pages: opts.pages, hidden: wantHidden, verify: false });
          if (!more.removedTotal) break;
          cur = more.bytes;
          verify.extra += more.removedTotal;
          verify.rounds++;
        }
        outBytes = cur;
      }
      /* 圈的块落在那一页之外（页号超了 / 不在勾选范围）要一条一条说清楚，不能默默少抹 */
      if (areaMode && !opts.dryRun) {
        areas.forEach(function (a) {
          if (a.page > total) areaRes.missedPages.push({ page: a.page, why: '这份一共 ' + total + ' 页，没有这一页' });
          else if (!scannedPages[a.page]) areaRes.missedPages.push({ page: a.page, why: '这页不在勾选的页范围里，没动' });
        });
      }
      var scannedN = only ? Object.keys(only).length : total;
      /* 圈块这一路的自查：拿产物再扫一遍同一些块，块里还能定位、又还不是空白的文字必须是 0 条。
         位置定不出的（字体读不出、没先设字体）与块里的图片各数各报——图片只是被盖住，像素还在文件里。 */
      if (areaMode && !opts.dryRun && opts.verify !== false) {
        verify.checked = true;
        var probeA = await this.redact(outBytes, { areas: opts.areas, pages: opts.pages, verify: false, dryRun: true });
        areaRes.left = probeA.area.runs;
        areaRes.leftNoPos = probeA.area.noPos;
        areaRes.imgCover = probeA.area.imgIn;
        /* 两个口径各数各的：只圈块时把块里的残留当成「自检还剩」，混用时别覆盖关键词那个数 */
        if (!words.length && !patEnts.length) verify.left = areaRes.left;
      }
      return {
        bytes: outBytes,
        keywords: words,
        patterns: (opts.patterns || []).map(function (p) { return String(p == null ? '' : p).trim(); }).filter(function (p) { return p.length > 0; }),
        labels: words.concat(patLabels),
        removed: removed, skipped: skipped, unreadable: unreadable, shared: shared,
        imageOnly: imgOnly,
        hits: hits, hitsTotal: hitsTotal, perWord: perWord,
        pages: total, scanned: scannedN, streams: touched,
        removedTotal: markedTotal, verify: verify,
        area: areaRes,
        hidden: hid, hiddenCleared: hiddenCleared, hiddenTotal: hid.cleared,
        inputBytes: input.length, outputBytes: outBytes ? outBytes.length : 0
      };
    },

    /* ---------- 表单字段读写（A4）：读出清单 / 按字段名写入值 ---------- */

    async formFields(bytes, opts) {
      var L = lib();
      var doc = await this.load(bytes, opts);
      var ctx = doc.context;
      if (ctx.trailerInfo && ctx.trailerInfo.Encrypt && ctx.lookup(ctx.trailerInfo.Encrypt)) {
        throw new Error('这份 PDF 还带着口令，先解锁再看表单字段');
      }
      var f = readForm(L, ctx, doc);
      var counts = { text: 0, button: 0, choice: 0, sig: 0, other: 0 };
      f.fields.forEach(function (x) {
        if (x.bad) return;
        if (x.ft === 'Tx') counts.text++;
        else if (x.ft === 'Btn') counts.button++;
        else if (x.ft === 'Ch') counts.choice++;
        else if (x.ft === 'Sig') counts.sig++;
        else counts.other++;
      });
      return {
        hasForm: !!f.acro, pages: f.pages, fields: f.fields, counts: counts,
        xfa: f.xfa, needAppearances: f.needAppearances, sigFlags: f.sigFlags,
        total: f.fields.filter(function (x) { return !x.bad; }).length
      };
    },

    /* ---------- 两版对比（A9）：逐页文字 / 版式 / 图片数 / 批注数，外加元数据 / 书签 / 表单 ----------
       取字用的是引擎自己的内容流词法（命令行里没有 pdf.js，不能一边用 pdf.js 一边用不上的口径）：
       先查 /ToUnicode；简单字体（Type1 / TrueType）没对照表时按 WinAnsi 猜，并在结果里标记「猜的」；
       Type0 没对照表、Type3、看不懂的滤镜一律报「读不出」，不拿乱码去比。
       默认只比文字、版式、图片数、批注数和内容流哈希。界面里传 opts.pixel 时，
       再把「字节上已经看出不同」的页用 pdf.js 按同一宽度各渲染一遍、逐像素比（见 pixelCompare）；
       两侧页面尺寸不同时只比共同可见的那块纸面（同旋转才比），并在结果里单列页数。
       命令行没有画布，opts.pixel 会如实返回「这个入口做不了」，不假装比过。 */
    async diff(bytesA, bytesB, opts) {
      opts = opts || {};
      var L = lib();
      var docA = await this.load(bytesA, opts);
      var docB = await this.load(bytesB, opts);
      [docA, docB].forEach(function (d) {
        var c = d.context;
        if (c.trailerInfo && c.trailerInfo.Encrypt && c.lookup(c.trailerInfo.Encrypt)) {
          throw new Error('这份 PDF 还带着口令，先解锁再比较');
        }
      });

      /* WinAnsi 和 Latin-1 只在 0x80–0x9F 这一段不同，其余逐字节就是码位 */
      var WMAP = {
        0x80: '\u20ac', 0x82: '\u201a', 0x83: '\u0192', 0x84: '\u201e', 0x85: '\u2026',
        0x86: '\u2020', 0x87: '\u2021', 0x88: '\u02c6', 0x89: '\u2030', 0x8a: '\u0160',
        0x8b: '\u2039', 0x8c: '\u0152', 0x8e: '\u017d', 0x91: '\u2018', 0x92: '\u2019',
        0x93: '\u201c', 0x94: '\u201d', 0x95: '\u2022', 0x96: '\u2013', 0x97: '\u2014',
        0x98: '\u02dc', 0x99: '\u2122', 0x9a: '\u0161', 0x9b: '\u203a', 0x9c: '\u0153',
        0x9e: '\u017e', 0x9f: '\u0178'
      };
      function winText(raw) {
        var s = '';
        for (var i = 0; i < raw.length; i++) {
          var b = raw[i];
          s += WMAP[b] != null ? WMAP[b] : String.fromCharCode(b);
        }
        return s;
      }
      function fnvStep(h, u8) {
        for (var i = 0; i < u8.length; i++) { h ^= u8[i]; h = Math.imul(h, 0x01000193) >>> 0; }
        return h;
      }
      function streamsOf(ctx, node) {
        var list = [];
        var conts = null;
        try { conts = node.Contents ? node.Contents() : null; } catch (e) { conts = null; }
        if (conts instanceof L.PDFArray) {
          for (var i = 0; i < conts.size(); i++) {
            var co = ctx.lookup(conts.get(i));
            if (co instanceof L.PDFStream) list.push(co);
          }
        } else if (conts instanceof L.PDFStream) list.push(conts);
        else if (conts) { var co2 = ctx.lookup(conts); if (co2 instanceof L.PDFStream) list.push(co2); }
        return list;
      }
      /* 内容流解压：只认 FlateDecode；别的滤镜（LZW / ASCII85…）不猜，整页如实报读不出 */
      async function streamBytes(ctx, st) {
        var raw = st.contents ? st.contents : new Uint8Array(0);
        var filt = st.dict ? st.dict.get(L.PDFName.of('Filter')) : null;
        if (filt instanceof L.PDFRef) filt = ctx.lookup(filt);
        if (!filt) return { bytes: raw, bad: null };
        if (filt instanceof L.PDFArray) {
          if (filt.size() !== 1) return { bytes: raw, bad: '内容流叠了多层滤镜，读不出' };
          filt = filt.get(0);
          if (filt instanceof L.PDFRef) filt = ctx.lookup(filt);
        }
        var nm = String(filt).replace(/^\//, '');
        if (nm !== 'FlateDecode') return { bytes: raw, bad: '内容流用的滤镜是 ' + nm + '，读不出' };
        var inf = await inflateZlib(raw);
        if (!inf) return { bytes: raw, bad: '内容流解压失败' };
        return { bytes: inf, bad: null };
      }

      /* 一份文件一个读字器：字体解码按对象缓存，两页共用同一个字体只解一次 */
      function makeReader(doc) {
        var ctx = doc.context;
        var fonts = [];
        async function fontOf(fd) {
          for (var i = 0; i < fonts.length; i++) if (fonts[i].obj === fd) return fonts[i].info;
          var info = await fontDecode(L, ctx, fd);
          if (info.bad && !info.cid && !info.t3) {
            info = { codeLen: 1, win: true, blank: new Uint8Array([32]), cid: false };
          }
          fonts.push({ obj: fd, info: info });
          return info;
        }
        async function walk(u8, resDict, depth, state, path) {
          var lex = lexContent(u8);
          if (lex.bad) return lex.bad;
          var toks = lex.toks, pending = [], font = null, stack = [], i, j;
          /* 文本矩阵只用来记「每个显示算子从哪开始画」，不参与取字本身；
             位置不进 ntext，所以「字同位置不同」仍能如实分成另一档 */
          var tlm = [1, 0, 0, 1, 0, 0], tl = 0;
          function r2(v) { return Math.round(v * 100) / 100; }
          function numsBefore(n) {
            var out = [];
            for (var k = pending.length - 1; k >= 0 && out.length < n; k--) {
              if (pending[k].t !== 'num') break;
              out.unshift(parseFloat(asciiSlice(u8, pending[k].a, pending[k].b)));
            }
            if (out.length !== n) return null;
            for (var m = 0; m < n; m++) if (!isFinite(out[m])) return null;
            return out;
          }
          function nextLine() {
            tlm = [tlm[0], tlm[1], tlm[2], tlm[3],
              tlm[4] - tl * tlm[2], tlm[5] - tl * tlm[3]];
          }
          function markShow() {
            if (!state._added) return;
            state._added = 0;
            state.pos.push([r2(tlm[4]), r2(tlm[5])]);
          }
          function nameBefore() {
            for (var k = pending.length - 1; k >= 0; k--) if (pending[k].t === 'name') return pending[k].v;
            return null;
          }
          function strBefore() {
            for (var k = pending.length - 1; k >= 0; k--) if (pending[k].t === 'str') return pending[k];
            return null;
          }
          function strsInArray() {
            var arr = [];
            for (var k = pending.length - 1; k >= 0; k--) {
              if (pending[k].t === 'open') {
                for (var m = k + 1; m < pending.length; m++) if (pending[m].t === 'str') arr.push(pending[m]);
                break;
              }
            }
            return arr;
          }
          async function addStr(tok) {
            var raw = operandBytes(u8, tok.a, tok.b);
            if (!raw) return '字符串操作数写法读不懂';
            if (!raw.length) return null;
            if (!font) return '显示文字之前没有设置字体';
            if (font.bad) return font.bad;
            var s = '';
            if (font.map) {
              var cl = font.codeLen, at = 0;
              while (at + cl <= raw.length) {
                var v = font.map[hexUp(raw.subarray(at, at + cl))];
                s += v == null ? '\ufffd' : v;
                at += cl;
              }
              if (at < raw.length) s += '\ufffd';
            } else if (font.direct) {
              s += u16be(raw);
            } else {
              state.approx = true;
              s += winText(raw);
            }
            if (s) { state.parts.push(s); state._added++; }
            return null;
          }
          for (i = 0; i < toks.length; i++) {
            var t = toks[i];
            if (t.t !== 'op') { pending.push(t); continue; }
            var opv = t.v;
            if (opv === 'Tf') {
              var nm = nameBefore();
              pending = [];
              var fd = null;
              if (resDict && resDict.lookup && nm) {
                var fdx = resDict.lookup(L.PDFName.of('Font'));
                fdx = fdx instanceof L.PDFRef ? ctx.lookup(fdx) : fdx;
                fd = fdx && fdx.lookup ? fdx.lookup(L.PDFName.of(nm)) : null;
                fd = fd instanceof L.PDFRef ? ctx.lookup(fd) : fd;
              }
              font = fd ? await fontOf(fd) : { bad: '资源里找不到字体 /' + (nm || '?') };
              continue;
            }
            if (opv === 'q') { stack.push(font); pending = []; continue; }
            if (opv === 'Q') { if (stack.length) font = stack.pop(); pending = []; continue; }
            if (opv === 'BT') { tlm = [1, 0, 0, 1, 0, 0]; tl = 0; pending = []; continue; }
            if (opv === 'Tm') {
              var m6 = numsBefore(6);
              pending = [];
              if (m6) tlm = m6;
              continue;
            }
            if (opv === 'Td' || opv === 'TD') {
              var m2 = numsBefore(2);
              pending = [];
              if (m2) {
                tlm = [tlm[0], tlm[1], tlm[2], tlm[3],
                  m2[0] * tlm[0] + m2[1] * tlm[2] + tlm[4],
                  m2[0] * tlm[1] + m2[1] * tlm[3] + tlm[5]];
                if (opv === 'TD') tl = -m2[1];
              }
              continue;
            }
            if (opv === 'TL') {
              var m1 = numsBefore(1);
              pending = [];
              if (m1) tl = m1[0];
              continue;
            }
            if (opv === 'T*' || opv === "'" || opv === '"') {
              if (state.parts.length) state.parts.push('\n');
              nextLine();
              if (opv === 'T*') { pending = []; continue; }
              var s1 = strBefore();
              pending = [];
              if (!s1) return '有 ' + opv + ' 但前面没有字符串';
              var e1 = await addStr(s1);
              if (e1) return e1;
              markShow();
              continue;
            }
            if (opv === 'Tj') {
              var s2 = strBefore();
              pending = [];
              if (!s2) return '有 Tj 但前面没有字符串';
              var e2 = await addStr(s2);
              if (e2) return e2;
              markShow();
              continue;
            }
            if (opv === 'TJ') {
              var arr = strsInArray();
              pending = [];
              if (!arr.length) return '有 TJ 但操作数不是字符串数组';
              for (j = 0; j < arr.length; j++) { var e3 = await addStr(arr[j]); if (e3) return e3; }
              markShow();
              continue;
            }
            if (opv === 'Do') {
              var nm2 = nameBefore();
              pending = [];
              if (!nm2) continue;
              var xo = resDict && resDict.lookup ? resDict.lookup(L.PDFName.of('XObject')) : null;
              xo = xo instanceof L.PDFRef ? ctx.lookup(xo) : xo;
              if (!xo || !xo.lookup) continue;
              var target = xo.lookup(L.PDFName.of(nm2));
              target = target instanceof L.PDFRef ? ctx.lookup(target) : target;
              if (!(target instanceof L.PDFStream)) continue;
              var st2 = target.dict ? target.dict.get(L.PDFName.of('Subtype')) : null;
              var stS = String(st2);
              if (stS === '/Image') {
                state.images++;
                /* 图片像素不展开比，但图片对象本身的字节要进哈希：
                   换了图、帧数又没变的页面靠这一条才认得出「内容变了」 */
                if (target.contents) state.hash = fnvStep(state.hash, target.contents);
                continue;
              }
              if (stS !== '/Form') continue;
              if (depth >= 8) return '表单嵌套超过 8 层';
              var tag = target.ref ? String(target.ref) : ('emb' + nm2);
              if (path.indexOf(tag) >= 0) return '表单互相引用，成环了';
              var subRes = target.dict.get(L.PDFName.of('Resources'));
              subRes = subRes instanceof L.PDFRef ? ctx.lookup(subRes) : subRes;
              var use = (subRes && subRes.lookup) ? subRes : resDict;
              var dec = await streamBytes(ctx, target);
              state.hash = fnvStep(state.hash, dec.bytes);
              if (dec.bad) { state.bad.push(dec.bad); continue; }
              var e4 = await walk(dec.bytes, use, depth + 1, state, path.concat([tag]));
              if (e4) return e4;
              continue;
            }
            pending = [];
          }
          return null;
        }
        async function readPage(page) {
          var node = page.node;
          var state = { parts: [], images: 0, approx: false, bad: [], hash: 0x811c9dc5, pos: [], _added: 0 };
          var res = resourcesOf(L, ctx, node);
          var list = streamsOf(ctx, node);
          if (!list.length) state.bad.push('这一页没有内容流');
          for (var i = 0; i < list.length; i++) {
            var dec = await streamBytes(ctx, list[i]);
            state.hash = fnvStep(state.hash, dec.bytes);
            state.hash = fnvStep(state.hash, new Uint8Array([0]));
            if (dec.bad) { state.bad.push(dec.bad); continue; }
            var e = await walk(dec.bytes, res, 0, state, []);
            if (e) state.bad.push(e);
          }
          var w = 0, h = 0;
          try { var cb = page.getCropBox(); w = cb.width; h = cb.height; } catch (e5) {
            try { var mb = page.getMediaBox(); w = mb.width; h = mb.height; } catch (e6) { w = page.getWidth(); h = page.getHeight(); }
          }
          var rot = 0;
          try { rot = (((page.getRotation().angle || 0) % 360) + 360) % 360; } catch (e7) { rot = 0; }
          var annots = 0;
          try {
            var an = node.Annots ? node.Annots() : null;
            if (an instanceof L.PDFRef) an = ctx.lookup(an);
            annots = an && typeof an.size === 'function' ? an.size() : 0;
          } catch (e8) { annots = 0; }
          return {
            text: state.parts.join(''), images: state.images, approx: state.approx,
            bad: state.bad, hash: state.hash, w: w, h: h, rot: rot, annots: annots, pos: state.pos
          };
        }
        return { doc: doc, readPage: readPage };
      }

      var rA = makeReader(docA), rB = makeReader(docB);
      var nodesA = docA.getPages(), nodesB = docB.getPages();
      var pagesA = [], pagesB = [], i;
      for (i = 0; i < nodesA.length; i++) pagesA.push(await rA.readPage(nodesA[i]));
      for (i = 0; i < nodesB.length; i++) pagesB.push(await rB.readPage(nodesB[i]));

      function round2(v) { return Math.round((v || 0) * 100) / 100; }
      function geo(p) { return round2(p.w) + 'x' + round2(p.h) + '@' + p.rot; }
      function norm(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }
      function excerpt(s) {
        var t = String(s || '').replace(/\s+/g, ' ').trim();
        return t.length > 200 ? t.slice(0, 200) + '…' : t;
      }
      function brief(p) {
        return { w: round2(p.w), h: round2(p.h), rot: p.rot, images: p.images, annots: p.annots, chars: p.text.length };
      }
      /* 页指纹：纸面文字 + 内容流哈希。读不出的页不给指纹，免得拿假锚点把页配错。 */
      pagesA.forEach(function (p) { p.ntext = norm(p.text); });
      pagesB.forEach(function (p) { p.ntext = norm(p.text); });
      function pageSig(p) {
        if (p.bad.length) return null;
        return p.ntext + '\u0000' + p.hash;
      }
      function bigramsOf(s) {
        var m = {}, n2 = 0, i2, k;
        s = String(s || '').slice(0, 300);
        for (i2 = 0; i2 < s.length - 1; i2++) {
          k = s.substr(i2, 2);
          m[k] = (m[k] || 0) + 1;
          n2++;
        }
        return { m: m, n: n2 };
      }
      function bgOf(p) {
        if (!p.bg) p.bg = bigramsOf(p.ntext);
        return p.bg;
      }
      /* 缺口里的相似度：字二元组 Dice 系数。用来认出「这一页是改过的旧页」而不是「插进来的新页」 */
      function gapSim(pa, pb) {
        if (pa.ntext === pb.ntext) return 1;
        if (!pa.ntext || !pb.ntext) return 0;
        var A = bgOf(pa), B = bgOf(pb), hit = 0, k;
        for (k in A.m) if (B.m[k]) hit += Math.min(A.m[k], B.m[k]);
        return (A.n && B.n) ? (2 * hit) / (A.n + B.n) : 0;
      }
      /* 页序对齐：先按指纹求两边的最长公共子序列当锚点，再把锚点之间剩下的页配上。
         中间插一页 / 删一页时，后面没动的页仍配回原页，不会一路误报「文字变了」；
         缺口两边页数不等时按文字相似度配，免得把「插进来的新页」跟「改过的旧页」错配。
         页数乘积过大时不跑 DP，退回按页序配对并如实报。 */
      var ALIGN_CAP = 2500000, GAP_CAP = 40000, GAP_SIM_MIN = 0.3;
      function alignPages(A, B) {
        var n = A.length, m = B.length, sigA = [], sigB = [], k;
        for (k = 0; k < n; k++) sigA.push(pageSig(A[k]));
        for (k = 0; k < m; k++) sigB.push(pageSig(B[k]));
        var marks = [], used = n > 0 && m > 0 && n * m <= ALIGN_CAP;
        if (used) {
          var W = m + 1, dp = new Int32Array((n + 1) * W), i2, j2;
          for (i2 = n - 1; i2 >= 0; i2--) {
            for (j2 = m - 1; j2 >= 0; j2--) {
              dp[i2 * W + j2] = (sigA[i2] !== null && sigA[i2] === sigB[j2])
                ? dp[(i2 + 1) * W + j2 + 1] + 1
                : Math.max(dp[(i2 + 1) * W + j2], dp[i2 * W + j2 + 1]);
            }
          }
          i2 = 0; j2 = 0;
          while (i2 < n && j2 < m) {
            if (sigA[i2] !== null && sigA[i2] === sigB[j2]) { marks.push([i2, j2]); i2++; j2++; }
            else if (dp[(i2 + 1) * W + j2] >= dp[i2 * W + j2 + 1]) i2++;
            else j2++;
          }
        }
        var pa2 = 0, pb2 = 0, pairs = [];
        function byOrder(fromA, toA, fromB, toB) {
          var ca = toA - fromA, cb = toB - fromB, t = 0, kk = Math.min(ca, cb);
          for (; t < kk; t++) pairs.push([fromA + t, fromB + t]);
          for (; t < ca; t++) pairs.push([fromA + t, null]);
          for (t = kk; t < cb; t++) pairs.push([null, fromB + t]);
        }
        function gap(toA, toB) {
          var ca = toA - pa2, cb = toB - pb2, i2, j2, t;
          if (ca === cb || !ca || !cb || ca * cb > GAP_CAP) {
            byOrder(pa2, toA, pb2, toB);
            pa2 = toA; pb2 = toB; return;
          }
          var rows = [], sim;
          for (i2 = 0; i2 <= ca; i2++) rows.push(new Float64Array(cb + 1));
          for (i2 = ca - 1; i2 >= 0; i2--) {
            for (j2 = cb - 1; j2 >= 0; j2--) {
              var best = Math.max(rows[i2 + 1][j2], rows[i2][j2 + 1]);
              sim = gapSim(A[pa2 + i2], B[pb2 + j2]);
              if (sim >= GAP_SIM_MIN) {
                var v = rows[i2 + 1][j2 + 1] + sim;
                if (v > best) best = v;
              }
              rows[i2][j2] = best;
            }
          }
          i2 = 0; j2 = 0;
          while (i2 < ca || j2 < cb) {
            if (i2 < ca && j2 < cb) {
              sim = gapSim(A[pa2 + i2], B[pb2 + j2]);
              if (sim >= GAP_SIM_MIN && Math.abs(rows[i2][j2] - (rows[i2 + 1][j2 + 1] + sim)) < 1e-9) {
                pairs.push([pa2 + i2, pb2 + j2]); i2++; j2++; continue;
              }
            }
            if (j2 >= cb || (i2 < ca && rows[i2 + 1][j2] >= rows[i2][j2 + 1])) {
              pairs.push([pa2 + i2, null]); i2++;
            } else {
              pairs.push([null, pb2 + j2]); j2++;
            }
          }
          pa2 = toA; pb2 = toB;
        }
        for (k = 0; k < marks.length; k++) {
          gap(marks[k][0], marks[k][1]);
          pairs.push(marks[k]);
          pa2 = marks[k][0] + 1; pb2 = marks[k][1] + 1;
        }
        gap(n, m);
        return {
          pairs: pairs, anchors: marks.length, used: used,
          fallback: used ? null : (n * m > ALIGN_CAP ? '页数太多，按页序配对' : null)
        };
      }
      /* 两侧显示算子的起点位置一一对不上就不下结论（比如重存时把一段拆成多个 TJ），
         只有「算子个数一致且至少有一步挪了 > 0.5 磅」才算位置变了 */
      function posMoved(pa, pb) {
        var A = pa.pos || [], B = pb.pos || [];
        if (!A.length || A.length !== B.length) return null;
        var max = 0, runs = 0, k, dx, dy, dd;
        for (k = 0; k < A.length; k++) {
          dx = A[k][0] - B[k][0]; dy = A[k][1] - B[k][1];
          dd = Math.sqrt(dx * dx + dy * dy);
          if (dd > max) max = dd;
          if (dd > 0.5) runs++;
        }
        return runs ? { max: Math.round(max * 10) / 10, runs: runs } : null;
      }
      function cmpPage(pa, pb) {
        if (pa.bad.length || pb.bad.length) return 'unreadable';
        var ta = pa.ntext, tb = pb.ntext;
        if (ta !== tb) return 'text';
        if (geo(pa) !== geo(pb)) return 'geometry';
        if (pa.images !== pb.images || pa.annots !== pb.annots) return 'objects';
        if (pa.hash !== pb.hash) {
          if (ta === '' && (pa.images || pb.images)) return 'imageOnly';
          if (posMoved(pa, pb)) return 'textMoved';
          return 'sameText';
        }
        return 'same';
      }
      var counts = { same: 0, sameText: 0, textMoved: 0, geometry: 0, objects: 0, text: 0, unreadable: 0, imageOnly: 0, added: 0, removed: 0, moved: 0 };
      var al = alignPages(pagesA, pagesB);
      var pages = [], shifted = 0, maxShift = 0;
      for (i = 0; i < al.pairs.length; i++) {
        var ai = al.pairs[i][0], bi = al.pairs[i][1];
        var pa = ai == null ? null : pagesA[ai], pb = bi == null ? null : pagesB[bi];
        var st;
        if (!pa) st = 'added';
        else if (!pb) st = 'removed';
        else st = cmpPage(pa, pb);
        counts[st]++;
        var ent = {
          page: i + 1, status: st, a: pa ? brief(pa) : null, b: pb ? brief(pb) : null,
          aPage: ai == null ? null : ai + 1, bPage: bi == null ? null : bi + 1
        };
        if (ai != null && bi != null && ai !== bi) {
          ent.shift = bi - ai;
          shifted++;
          if (Math.abs(ent.shift) > maxShift) maxShift = Math.abs(ent.shift);
        }
        if (st === 'text' || st === 'sameText' || st === 'geometry') {
          ent.a.text = excerpt(pa.text);
          ent.b.text = excerpt(pb.text);
        }
        if (st === 'textMoved') ent.moved = posMoved(pa, pb);
        if (st === 'unreadable') {
          ent.a.why = pa.bad.slice(0, 3);
          ent.b.why = pb.bad.slice(0, 3);
        }
        pages.push(ent);
      }
      /* 同一页只是挪了位置：被当成「新增 / 少了」的两条，指纹一样就合成一条 moved */
      var movedN = 0;
      if (counts.added && counts.removed) {
        var taken = {}, q, ix;
        for (ix = 0; ix < pages.length; ix++) {
          if (pages[ix].status !== 'removed') continue;
          var sg = pageSig(pagesA[pages[ix].aPage - 1]);
          if (sg === null) continue;
          for (q = 0; q < pages.length; q++) {
            if (pages[q].status !== 'added' || taken[q]) continue;
            if (pageSig(pagesB[pages[q].bPage - 1]) !== sg) continue;
            taken[q] = 1;
            pages[ix].status = 'moved';
            pages[ix].b = pages[q].b;
            pages[ix].bPage = pages[q].bPage;
            pages[ix].shift = pages[q].bPage - pages[ix].aPage;
            pages[q].drop = true;
            counts.removed--; counts.added--; counts.moved++;
            movedN++;
            break;
          }
        }
        if (movedN) {
          var kept = [];
          pages.forEach(function (e) { if (!e.drop) kept.push(e); });
          pages = kept;
          pages.forEach(function (e, ix2) { e.page = ix2 + 1; });
        }
      }

      /* 像素比对（界面可选）：只比「字节上已经看出不同」的页。
         两边都用 pdf.js 渲染，比的是纸面而不是字节：重新编码过的扫描件
         纸面其实没变就能说「像素一样」，图里真改了才报「像素差 N%」。
         尺寸不同的两页（裁边前后、页边不同）只比共同可见的那块，且要求旋转相同；
         交集按两页各自的显示坐标算，用 canvas 平移对齐后逐像素比。交集没有或太小就如实不比对。
         容差 16/255 是为了不把抗锯齿与编码噪声当成内容变化；页数上限 60 是明说的成本。 */
      async function pixelCompare() {
        if (typeof document === 'undefined') {
          return { done: false, why: '这个入口没有画布（命令行），像素比对只在界面里做' };
        }
        if (!pdfjsLib) return { done: false, why: 'pdf.js 没加载，像素比对做不了' };
        var PX_W = 300, PX_TOL = 16, PX_CAP = 60;
        var todo = [], q;
        for (q = 0; q < pages.length; q++) {
          var e0 = pages[q];
          if (e0.status === 'same' || e0.aPage == null || e0.bPage == null) continue;
          todo.push(e0);
        }
        var sum = { compare: 0, changed: 0, sizeDiff: 0, failed: 0, skipped: 0, overlap: 0 };
        if (!todo.length) return { done: true, width: PX_W, tol: PX_TOL, compare: 0, changed: 0, sizeDiff: 0, failed: 0, skipped: 0, overlap: 0 };
        var dA2 = await PDFJS.open(bytesA), dB2 = await PDFJS.open(bytesB);
        var cvA = document.createElement('canvas'), cvB = document.createElement('canvas');
        var cA = cvA.getContext('2d', { alpha: false }), cB = cvB.getContext('2d', { alpha: false });
        for (q = 0; q < todo.length; q++) {
          PT.checkCancel();
          var ent0 = todo[q];
          if (q >= PX_CAP) { ent0.px = { skip: '超出 ' + PX_CAP + ' 页上限' }; sum.skipped++; continue; }
          try {
            var pgA = await dA2.getPage(ent0.aPage), pgB = await dB2.getPage(ent0.bPage);
            var geo = paintGeometry(pgA, pgB, PX_W);
            if (geo.why) { ent0.px = { skip: geo.why }; sum.sizeDiff++; continue; }
            if (geo.equal) {
              await PDFJS.renderToCanvas(dA2, ent0.aPage, cvA, PX_W);
              await PDFJS.renderToCanvas(dB2, ent0.bPage, cvB, PX_W);
            } else {
              await PDFJS.renderRectToCanvas(dA2, ent0.aPage, cvA, {
                x: geo.rectA.x, y: geo.rectA.y, w: geo.rectA.w, h: geo.rectA.h, scale: geo.scale });
              await PDFJS.renderRectToCanvas(dB2, ent0.bPage, cvB, {
                x: geo.rectB.x, y: geo.rectB.y, w: geo.rectB.w, h: geo.rectB.h, scale: geo.scale });
            }
            var overlap = !!geo.overlap;
            if (cvA.width !== cvB.width || cvA.height !== cvB.height) {
              ent0.px = { skip: '两侧页面尺寸不同' }; sum.sizeDiff++; continue;
            }
            var da = cA.getImageData(0, 0, cvA.width, cvA.height).data;
            var db = cB.getImageData(0, 0, cvB.width, cvB.height).data;
            var changed = 0, npx = cvA.width * cvA.height, j2;
            var bx0 = 1e9, by0 = 1e9, bx1 = -1, by1 = -1;
            for (j2 = 0; j2 < da.length; j2 += 4) {
              var dr = Math.abs(da[j2] - db[j2]);
              var dg = Math.abs(da[j2 + 1] - db[j2 + 1]);
              var dbl = Math.abs(da[j2 + 2] - db[j2 + 2]);
              if ((dr > dg ? (dr > dbl ? dr : dbl) : (dg > dbl ? dg : dbl)) > PX_TOL) {
                changed++;
                var pxi = (j2 / 4) % cvA.width, pyi = Math.floor((j2 / 4) / cvA.width);
                if (pxi < bx0) bx0 = pxi;
                if (pxi > bx1) bx1 = pxi;
                if (pyi < by0) by0 = pyi;
                if (pyi > by1) by1 = pyi;
              }
            }
            ent0.px = { ratio: changed / npx, changed: changed, w: cvA.width, h: cvA.height };
            if (changed) {
              /* 变化像素的外接框，按画布比例归一化（y 从上往下），给界面报「变化在页面哪一带」 */
              ent0.px.box = {
                x: Math.round(bx0 / cvA.width * 1e4) / 1e4,
                y: Math.round(by0 / cvA.height * 1e4) / 1e4,
                w: Math.round((bx1 - bx0 + 1) / cvA.width * 1e4) / 1e4,
                h: Math.round((by1 - by0 + 1) / cvA.height * 1e4) / 1e4
              };
            }
            if (overlap) { ent0.px.overlap = true; sum.overlap++; }
            sum.compare++;
            if (changed) sum.changed++;
          } catch (err) {
            ent0.px = { skip: '渲染失败：' + ((err && err.message) || String(err)) };
            sum.failed++;
          }
          if (q % 5 === 4) await new Promise(function (r) { setTimeout(r, 0); });
        }
        try { await dA2.destroy(); await dB2.destroy(); } catch (e9) { /* 销毁失败不影响结论 */ }
        return {
          done: true, width: PX_W, tol: PX_TOL,
          compare: sum.compare, changed: sum.changed, overlap: sum.overlap,
          sizeDiff: sum.sizeDiff, failed: sum.failed, skipped: sum.skipped
        };
      }

      function metaOf(doc) {
        function g(name) {
          try { var v = doc[name](); return v == null ? '' : String(v).trim(); } catch (e) { return ''; }
        }
        return {
          title: g('getTitle'), author: g('getAuthor'), subject: g('getSubject'),
          keywords: g('getKeywords'), creator: g('getCreator'), producer: g('getProducer'),
          creationDate: g('getCreationDate'), modificationDate: g('getModificationDate')
        };
      }
      var metaA = metaOf(docA), metaB = metaOf(docB);
      var metaDiffs = [];
      ['title', 'author', 'subject', 'keywords', 'creator', 'producer', 'creationDate', 'modificationDate']
        .forEach(function (k) {
          if (metaA[k] !== metaB[k]) metaDiffs.push({ key: k, a: metaA[k], b: metaB[k] });
        });

      function flatOutline(doc) {
        var out = [];
        (function walkTree(list, depth) {
          (list || []).forEach(function (n) {
            /* 引擎内部的 page 是 0 基索引；对比结果给人看，统一换成页面上写着的第几页 */
            out.push({ title: String(n.title || '').trim(), page: n.page == null || n.page < 0 ? -1 : n.page + 1, depth: depth });
            if (n.children && n.children.length) walkTree(n.children, depth + 1);
          });
        })(tryReadOutline(L, doc), 0);
        return out;
      }
      var outA = flatOutline(docA), outB = flatOutline(docB);
      function outSig(list) { return list.map(function (x) { return x.title + '@' + x.page; }).join('\u0000'); }
      var outlineSame = outSig(outA) === outSig(outB);
      var outlineDiffs = [];
      if (!outlineSame) {
        for (i = 0; i < Math.max(outA.length, outB.length) && outlineDiffs.length < 50; i++) {
          var oa = outA[i] || null, ob = outB[i] || null;
          var sa = oa ? oa.title + '@' + oa.page : null;
          var sb = ob ? ob.title + '@' + ob.page : null;
          if (sa !== sb) outlineDiffs.push({ at: i + 1, a: sa, b: sb });
        }
      }

      function formSig(doc) {
        try {
          var f = readForm(L, doc.context, doc);
          return f.fields.filter(function (x) { return !x.bad; })
            .map(function (x) { return x.full + '\u0001' + x.ft + '\u0001' + (x.value == null ? '' : String(x.value)); });
        } catch (e) { return null; }
      }
      var sigA = formSig(docA), sigB = formSig(docB);
      var formsSame = (sigA && sigB) ? (sigA.join('\u0000') === sigB.join('\u0000')) : null;
      var formDiffs = [];
      if (formsSame === false) {
        var keyA = {}, keyB = {};
        sigA.forEach(function (x) { keyA[x] = 1; });
        sigB.forEach(function (x) { keyB[x] = 1; });
        sigA.forEach(function (x) { if (!keyB[x] && formDiffs.length < 50) formDiffs.push({ side: 'a', field: x.split('\u0001')[0] }); });
        sigB.forEach(function (x) { if (!keyA[x] && formDiffs.length < 50) formDiffs.push({ side: 'b', field: x.split('\u0001')[0] }); });
      }

      var approxA = 0, approxB = 0;
      pagesA.forEach(function (p) { if (p.approx) approxA++; });
      pagesB.forEach(function (p) { if (p.approx) approxB++; });

      var pageSame = pagesA.length === pagesB.length && counts.same === pagesA.length;
      var same = pageSame && metaDiffs.length === 0 && outlineSame && formsSame !== false;
      var pixel = opts.pixel ? await pixelCompare() : null;
      var out = {
        same: same, verified: same && formsSame !== null,
        aPages: pagesA.length, bPages: pagesB.length,
        pages: pages, counts: counts,
        align: {
          used: al.used, anchors: al.anchors, shifted: shifted, moved: movedN,
          maxShift: maxShift, fallback: al.fallback
        },
        meta: { same: metaDiffs.length === 0, diffs: metaDiffs },
        outline: { same: outlineSame, a: outA.length, b: outB.length, diffs: outlineDiffs },
        forms: {
          same: formsSame, readable: formsSame !== null,
          a: sigA ? sigA.length : 0, b: sigB ? sigB.length : 0, diffs: formDiffs
        },
        approx: { a: approxA, b: approxB }
      };
      if (pixel) out.pixel = pixel;
      return out;
    },

    /* 差异图（界面用）：把「变化页」按比对时同一块纸面、同一倍率各画一遍，
       旧版压成浅灰、相差超过容差的像素涂红，给用户看「到底变在哪一块」。
       只画前 cap 页（默认 6）；没有画布（命令行）如实返回 done:false，不假装画过。 */
    async diffPaint(bytesA, bytesB, pairs, opts) {
      opts = opts || {};
      if (typeof document === 'undefined' || !pdfjsLib) {
        return { done: false, why: '这个入口没有画布（命令行），差异图只在界面里能画' };
      }
      var PX_W = opts.width || 300, TOL = opts.tol || 16, CAP = opts.cap || 6;
      var list = (pairs || []).filter(function (x) { return x && x.a && x.b; }).slice(0, CAP);
      if (!list.length) return { done: true, width: PX_W, tol: TOL, cap: CAP, pages: [] };
      /* pdf.js 会把传进去的字节缓冲区转给 worker（转完就 detached）；这里先各拷一份，
         调用方手里的原件还能再点一次「看差异图」 */
      var dA2 = await PDFJS.open(bytesToU8(bytesA).slice(0)), dB2 = await PDFJS.open(bytesToU8(bytesB).slice(0));
      var cvA = document.createElement('canvas'), cvB = document.createElement('canvas');
      var cA = cvA.getContext('2d', { alpha: false }), cB = cvB.getContext('2d', { alpha: false });
      var out = [];
      for (var q = 0; q < list.length; q++) {
        PT.checkCancel();
        var item = list[q];
        try {
          var pgA = await dA2.getPage(item.a), pgB = await dB2.getPage(item.b);
          var geo = paintGeometry(pgA, pgB, PX_W);
          if (geo.why) { out.push({ a: item.a, b: item.b, skip: geo.why }); continue; }
          if (geo.equal) {
            await PDFJS.renderToCanvas(dA2, item.a, cvA, PX_W);
            await PDFJS.renderToCanvas(dB2, item.b, cvB, PX_W);
          } else {
            await PDFJS.renderRectToCanvas(dA2, item.a, cvA, {
              x: geo.rectA.x, y: geo.rectA.y, w: geo.rectA.w, h: geo.rectA.h, scale: geo.scale });
            await PDFJS.renderRectToCanvas(dB2, item.b, cvB, {
              x: geo.rectB.x, y: geo.rectB.y, w: geo.rectB.w, h: geo.rectB.h, scale: geo.scale });
          }
          if (cvA.width !== cvB.width || cvA.height !== cvB.height) {
            out.push({ a: item.a, b: item.b, skip: '两侧页面尺寸不同' }); continue;
          }
          var w = cvA.width, h = cvA.height;
          var da = cA.getImageData(0, 0, w, h).data;
          var db = cB.getImageData(0, 0, w, h).data;
          var cv = document.createElement('canvas');
          cv.width = w; cv.height = h;
          var cx = cv.getContext('2d', { alpha: false });
          var img = cx.createImageData(w, h), changed = 0;
          for (var j = 0; j < da.length; j += 4) {
            var dr = Math.abs(da[j] - db[j]);
            var dg = Math.abs(da[j + 1] - db[j + 1]);
            var dbl = Math.abs(da[j + 2] - db[j + 2]);
            var lum = da[j] * 0.299 + da[j + 1] * 0.587 + da[j + 2] * 0.114;
            var base = Math.round(255 - (255 - lum) * 0.45);
            if ((dr > dg ? (dr > dbl ? dr : dbl) : (dg > dbl ? dg : dbl)) > TOL) {
              img.data[j] = 220; img.data[j + 1] = 48; img.data[j + 2] = 48;
              changed++;
            } else {
              img.data[j] = base; img.data[j + 1] = base; img.data[j + 2] = base;
            }
            img.data[j + 3] = 255;
          }
          cx.putImageData(img, 0, 0);
          out.push({
            a: item.a, b: item.b, canvas: cv, w: w, h: h,
            changed: changed, ratio: changed / (w * h), overlap: !!geo.overlap
          });
        } catch (err) {
          out.push({ a: item.a, b: item.b, skip: '渲染失败：' + ((err && err.message) || String(err)) });
        }
        if (q % 3 === 2) await new Promise(function (r) { setTimeout(r, 0); });
      }
      try { await dA2.destroy(); await dB2.destroy(); } catch (e9) { /* 销毁失败不影响结论 */ }
      return { done: true, width: PX_W, tol: TOL, cap: CAP, pages: out };
    },

    async fillForm(bytes, fills, opts) {
      opts = opts || {};
      var L = lib();
      var req = [];
      (fills || []).forEach(function (x) {
        if (!x) return;
        var name = String(x.name == null ? '' : x.name).trim();
        if (!name) return;
        req.push({ name: name, value: x.value == null ? '' : String(x.value) });
      });
      if (!req.length) throw new Error('要先填上需要写入的字段和值');
      var doc = await this.load(bytes, opts);
      var ctx = doc.context;
      var input = bytesToU8(bytes);
      if (ctx.trailerInfo && ctx.trailerInfo.Encrypt && ctx.lookup(ctx.trailerInfo.Encrypt)) {
        throw new Error('这份 PDF 还带着口令，先解锁再填表');
      }
      var f = readForm(L, ctx, doc);
      if (!f.acro) throw new Error('这份 PDF 没有表单字段');
      var byName = {};
      f.fields.forEach(function (x) {
        if (x.bad || !x.full) return;
        if (!byName[x.full]) byName[x.full] = [];
        byName[x.full].push(x);
      });
      function norm(s) { return String(s == null ? '' : s).replace(/\s+/g, '').toLowerCase(); }
      var OFF_WORDS = { '': 1, '0': 1, 'off': 1, 'false': 1, 'no': 1, '否': 1, '不勾': 1, '未勾选': 1, '取消勾选': 1 };
      /* 复选框的内部状态名各家写法不同（ Acrobat 常见 /Yes、也有 /是 /1 /On ），让「是／勾上」这类
         口语值命中「唯一的那个可勾状态」；单选组有多个状态，不进这条兜底，仍要求填准确的状态名。 */
      var ON_WORDS = { '1': 1, 'on': 1, 'true': 1, 'yes': 1, '是': 1, '对': 1, '勾': 1, '勾选': 1, '已勾': 1, '打勾': 1, '选中': 1 };
      var res = {
        /* asked/matched/changed/same：写没写、改没改；repaint：这些字段本身带着「旧值画在纸上」的
           外观流（/AP），本引擎只改值不重画——按规范置了 NeedAppearances，主流阅读器会重绘，
           只认现成外观的老阅读器可能仍显示旧值，所以这个数字必须如实报给用户。 */
        asked: req.length, matched: 0, changed: 0, same: 0, repaint: 0,
        missing: [], rejected: [], skipped: {}, rows: [], fields: f.fields.length, pages: f.pages,
        xfa: f.xfa, needBefore: f.needAppearances, needAfter: f.needAppearances
      };
      function skip(why) { res.skipped[why] = (res.skipped[why] || 0) + 1; }
      var checks = [];

      req.forEach(function (r) {
        var targets = byName[r.name];
        if (!targets) { res.missing.push(r.name); return; }
        res.matched++;
        var t0 = targets[0];
        if (t0.ft === 'Sig') { skip('签名字段'); res.rejected.push({ name: r.name, value: r.value, why: '签好名的字段不能改写，改了签名就作废' }); return; }
        if (t0.password) { skip('密码字段'); res.rejected.push({ name: r.name, value: r.value, why: '密码型字段不动：值要加密存，这里不猜' }); return; }
        if (t0.fileSelect) { skip('附件字段'); res.rejected.push({ name: r.name, value: r.value, why: '这个字段要的是文件对象，不是文字' }); return; }
        if (targets.every(function (x) { return x.readOnly; })) { skip('只读字段'); res.rejected.push({ name: r.name, value: r.value, why: '字段被设为只读，写不进去' }); return; }

        var want = r.value, applied = null;
        if (t0.ft === 'Tx') {
          if (t0.maxLen && want.length > t0.maxLen) {
            res.rejected.push({ name: r.name, value: want, why: '这个字段最多写 ' + t0.maxLen + ' 个字符，现在 ' + want.length + ' 个' });
            return;
          }
          var curTxt = targets.map(function (x) { return x.value; }).join('、');
          if (norm(curTxt) === norm(want)) { res.same++; return; }
          targets.forEach(function (x) {
            if (x.readOnly) { skip('只读字段（同名里跳过）'); return; }
            try { x.dict.set(L.PDFName.of('V'), L.PDFHexString.fromText(want)); } catch (e) { return; }
            res.changed++;
            if (x.ap) res.repaint++;
          });
          applied = { from: curTxt, to: want };
          checks.push({ name: r.name, expect: [norm(want)] });
        } else if (t0.ft === 'Btn') {
          var isOff = Object.prototype.hasOwnProperty.call(OFF_WORDS, norm(want));
          var hit = null;
          if (!isOff) {
            targets.forEach(function (x) {
              x.states.on.forEach(function (s) { if (!hit && norm(s.text) === norm(want)) hit = { f: x, s: s }; });
            });
          }
          var singles = [];
          if (!isOff && !hit) {
            targets.forEach(function (x) {
              x.states.on.forEach(function (s) {
                var dup = singles.some(function (y) { return norm(y.s.text) === norm(s.text); });
                if (!dup) singles.push({ f: x, s: s });
              });
            });
            if (singles.length === 1 && Object.prototype.hasOwnProperty.call(ON_WORDS, norm(want))) hit = singles[0];
          }
          if (!isOff && !hit) {
            var choices = [];
            targets.forEach(function (x) { x.states.on.forEach(function (s) { if (choices.indexOf(s.text) < 0) choices.push(s.text); }); });
            res.rejected.push({ name: r.name, value: want, why: '这个勾选框只能填这些状态之一：' + (choices.join(' / ') || '（这份里没找到可勾的状态）') });
            return;
          }
          var offObj = null;
          targets.forEach(function (x) { if (!offObj && x.states.off) offObj = x.states.off; });
          if (!offObj) offObj = L.PDFName.of('Off');
          var toText = hit ? hit.s.text : 'Off';
          /* 未勾选态按规范只有一个名字：/Off */
          var already = isOff
            ? targets.every(function (x) { return norm(x.value) === 'off'; })
            : targets.every(function (x) { return norm(x.value) === norm(hit.s.text); });
          if (already) {
            res.same++; return;
          }
          targets.forEach(function (x) {
            /* 单选组在有些工具写出来的文件里是「同名父字段写好几条」（MuPDF 就这么写，而且能把两条都写成选中）。
               每条父字段的 /V 只认它自己kid 的状态名，所以命中的那条写中的、其余一律 Off：
               统一写成同一个状态会造出 /V 指着一个本字段没有的状态，读回来自相矛盾。 */
            var mine = (hit && hit.f === x) ? hit.s.obj : offObj;
            try { x.dict.set(L.PDFName.of('V'), mine); } catch (e) { return; }
            arrItems(derefObj(L, ctx, dictGet(L, x.dict, 'Kids'))).forEach(function (kr) {
              var kd = derefObj(L, ctx, kr);
              if (!kd || typeof kd.set !== 'function') return;
              var ap = derefObj(L, ctx, dictGet(L, kd, 'AP'));
              var n = ap ? derefObj(L, ctx, dictGet(L, ap, 'N')) : null;
              var own = null, hasOff = null;
              if (n && typeof n.entries === 'function') {
                n.entries().forEach(function (e) {
                  var k = formText(L, e[0]);
                  if (k === 'Off') hasOff = e[0];
                  else if (!own) own = e[0];
                });
              }
              var setTo = (hit && kd === hit.s.kid) ? hit.s.obj : (hasOff || offObj);
              if (!setTo) return;
              try { kd.set(L.PDFName.of('AS'), setTo); } catch (e) {}
            });
            res.changed++;
            if (x.ap) res.repaint++;
          });
          applied = { from: targets.map(function (x) { return x.value; }).join('、'), to: toText };
          checks.push({ name: r.name, expect: [norm(toText)], buttons: true });
        } else if (t0.ft === 'Ch') {
          var pool = [];
          targets.forEach(function (x) { x.options.forEach(function (o) { pool.push({ o: o, f: x }); }); });
          var asks = t0.multiselect ? want.split(/[,;，；、|]+/).map(function (s) { return s.trim(); }).filter(Boolean) : [want.trim()];
          if (!t0.multiselect && asks.length === 1) asks = [want];
          var picked = [], bad = [];
          asks.forEach(function (a) {
            var m = null;
            pool.forEach(function (p) {
              if (m) return;
              if (norm(p.o.export) === norm(a) || norm(p.o.display) === norm(a)) m = p;
            });
            if (m) { if (picked.indexOf(m) < 0) picked.push(m); } else bad.push(a);
          });
          if (bad.length) {
            res.rejected.push({
              name: r.name, value: want,
              why: '选项里没有「' + bad.join('」「') + '」，可选：' + pool.map(function (p) { return p.o.display || p.o.export; }).join(' / ')
            });
            return;
          }
          if (!picked.length) { res.rejected.push({ name: r.name, value: want, why: '这份里这个选择框没有可选项' }); return; }
          var writeObjs = picked.map(function (p) {
            var o = p.o.obj;
            return (o && typeof o.size === 'function') ? o.get(0) : o;
          });
          var vObj = (t0.multiselect || writeObjs.length > 1) ? ctx.obj(writeObjs) : writeObjs[0];
          var toCh = picked.map(function (p) { return p.o.export; }).join('、');
          var nowCh = targets.map(function (x) { return x.values.join('、') || x.value; }).join('、');
          if (norm(nowCh) === norm(toCh)) { res.same++; return; }
          targets.forEach(function (x) {
            if (x.readOnly) { skip('只读字段（同名里跳过）'); return; }
            try { x.dict.set(L.PDFName.of('V'), vObj); } catch (e) { return; }
            res.changed++;
            if (x.ap) res.repaint++;
          });
          applied = { from: nowCh, to: toCh };
          checks.push({ name: r.name, expect: picked.map(function (p) { return norm(p.o.export); }) });
        } else {
          skip('认不出的字段类型');
          res.rejected.push({ name: r.name, value: want, why: '字段类型是 /' + (t0.ft || '?') + '，这一版只支持文本、勾选框、单选、下拉和列表' });
          return;
        }
        if (applied) res.rows.push({ name: r.name, page: t0.page, type: t0.ft, from: applied.from, to: applied.to });
      });

      if (res.changed) {
        try {
          f.acro.set(L.PDFName.of('NeedAppearances'), ctx.obj(true));
          res.needAfter = true;
        } catch (e) { skip('NeedAppearances 写不上'); }
      }
      if (f.xfa) {
        var xn = arrItems(derefObj(L, ctx, dictGet(L, f.acro, 'XFA'))).length;
        res.xfaEntries = xn;
        if (opts.dropXfa) {
          try { f.acro.delete(L.PDFName.of('XFA')); res.xfaDropped = xn; } catch (e) { skip('XFA 副本删不掉'); }
        }
      }
      var outBytes = res.changed ? await doc.save({ useObjectStreams: true }) : null;
      var verify = { checked: false, n: 0, left: 0, mismatch: [] };
      if (outBytes && checks.length) {
        verify.checked = true;
        verify.n = checks.length;
        var back = await this.formFields(outBytes, opts);
        var idx = {};
        /* 同名字段可能有好几条（单选组、跨页控件），自查要按「这个字段名当前被选中的是什么」比，
           而不是碰运气取最后一条。 */
        back.fields.forEach(function (x) {
          if (x.bad) return;
          if (!idx[x.full]) idx[x.full] = [];
          idx[x.full].push(x);
        });
        checks.forEach(function (c) {
          var xs = idx[c.name] || [];
          var got = [];
          xs.forEach(function (x) {
            (x.values && x.values.length ? x.values : [x.value]).forEach(function (v) {
              if (v == null || v === '') return;
              if (c.buttons && norm(v) === 'off') return;
              if (got.some(function (g) { return norm(g) === norm(v); })) return;
              got.push(v);
            });
          });
          if (c.buttons && !got.length) got.push('Off');
          var ok = got.map(norm).sort().join('|') === c.expect.slice().sort().join('|');
          if (!ok) { verify.left++; verify.mismatch.push({ name: c.name, want: c.expect.join('、'), got: got.join('、') }); }
        });
      }
      return {
        bytes: outBytes, missing: res.missing, rejected: res.rejected, skipped: res.skipped, rows: res.rows,
        asked: res.asked, matched: res.matched, changed: res.changed, same: res.same, repaint: res.repaint,
        fields: res.fields, pages: res.pages, xfa: res.xfa, xfaEntries: res.xfaEntries || 0,
        xfaDropped: res.xfaDropped || 0, needBefore: res.needBefore, needAfter: res.needAfter,
        verify: verify, inputBytes: input.length, outputBytes: outBytes ? outBytes.length : 0
      };
    },

    /* ---------- 扫描件 OCR：把显示坐标的文字框追加为不可见、可提取的文字 ---------- */
    ocrToDisplayPages(ocrPages) {
      // width/height 是显示方向的像素尺寸，OCR 以左上角为原点，文字层以左下角为原点。
      return ocrPages.map(function (p) {
        var page = p.index + 1, scale = p.scale;
        if (!Number.isFinite(scale) || scale <= 0) throw new Error('第 ' + page + ' 页的 OCR 缩放比例 scale 缺失或无效，请重新识别');
        if (!Number.isFinite(p.height) || p.height <= 0) throw new Error('第 ' + page + ' 页的 OCR 高度无效，请重新识别');
        var lines = p.lines.filter(function (line) {
          return line && typeof line.text === 'string' && line.text.trim();
        }).map(function (line) {
          var xs = [], ys = [], invalid = '第 ' + page + ' 页有无效的 OCR 四点框，请重新识别或检查 OCR JSON';
          if (!Array.isArray(line.box) || line.box.length !== 4) throw new Error(invalid);
          line.box.forEach(function (point) {
            // light-ocr 0.5.9 用 {x, y}，同时接受 OCR JSON 中的 [x, y]。
            var x = Array.isArray(point) ? point[0] : point && point.x;
            var y = Array.isArray(point) ? point[1] : point && point.y;
            if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(invalid);
            xs.push(x); ys.push(y);
          });
          var left = Math.min.apply(null, xs), right = Math.max.apply(null, xs);
          var top = Math.min.apply(null, ys), bottom = Math.max.apply(null, ys);
          return { text: line.text, x: left / scale, y: (p.height - bottom) / scale,
            w: (right - left) / scale, h: (bottom - top) / scale, confidence: line.confidence };
        });
        return { page: page, lines: lines };
      });
    },

    async addTextLayer(bytes, opts) {
      opts = opts || {};
      if (!opts.fontBytes || !opts.fontBytes.length) throw new Error('缺少 fontBytes，请传入 TrueType 字体文件的完整字节');
      if (!(opts.fontBytes instanceof Uint8Array)) throw new Error('fontBytes 必须是 TrueType 字体文件的 Uint8Array');
      if (!Array.isArray(opts.pages)) throw new Error('请通过 pages 传入 OCR 页码和文字行');
      var data = opts.fontBytes, font = textLayerTTF(data), input = bytesToU8(bytes);
      var doc = await this.load(input, opts), L = lib(), ctx = doc.context, nodes = doc.getPages();
      // pdf-lib 的 ignoreEncryption 只是「能读」，保存前必须自己拦下带口令的件，免得产出半个坏文件。
      if (ctx.trailerInfo && ctx.trailerInfo.Encrypt && ctx.lookup(ctx.trailerInfo.Encrypt)) {
        throw new Error('这份 PDF 还带着口令，先解锁再加文字层');
      }
      var rep = {
        bytes: null, pages: 0, lines: 0, chars: 0,
        font: { name: opts.fontName || font.name, bytes: 0, glyphs: 0, subset: false },
        missingChars: [], skipped: [], pagesDrawn: [], inputBytes: input.length, outputBytes: 0, check: {}
      };
      var used = new Uint8Array(font.glyphs), unicode = Object.create(null), missing = new Set(), plans = [];
      var minHeight = isNum(opts.minHeight) && opts.minHeight >= 0 ? opts.minHeight : 1;
      var skipText = opts.skipPagesWithText !== false, textDoc = null, requested = new Map();
      used[0] = 1;
      opts.pages.forEach(function (item) {
        var page = item && item.page;
        if (!Number.isInteger(page) || page < 1 || page > nodes.length) {
          rep.skipped.push({ page: page, why: '页码超出范围，请使用从 1 开始的原 PDF 页码' });
          return;
        }
        var entries = requested.get(page);
        if (!entries) { entries = []; requested.set(page, entries); }
        if (Array.isArray(item.lines)) item.lines.forEach(function (line) { entries.push(line); });
      });
      if (skipText && requested.size && pdfjsLib) {
        // pdf.js 可能转移缓冲区；引擎还要用原输入生成产物。
        try { textDoc = await PDFJS.open(new Uint8Array(input), { verbosity: 0 }); } catch (e) { /* 回到内容流判断 */ }
      }
      try {
        for (var entry of requested) {
          PT.checkCancel();
          var pageNo = entry[0], lines = entry[1], page = nodes[pageNo - 1], why = '';
          if (!lines.length) { rep.skipped.push({ page: pageNo, why: '没有 OCR 文字行' }); continue; }
          var res = resourcesOf(L, ctx, page.node), contents = textLayerContents(L, ctx, page.node), nativeText = false;
          if (textDoc) {
            try { nativeText = !!(await PDFJS.pageText(textDoc, pageNo)).trim(); } catch (e) { /* 回到内容流判断 */ }
          }
          var state;
          if (nativeText) why = '该页已有可提取文字';
          else {
            // 缺少预置 CMap 时，pdf.js 有时返回空白而不报错；仍须检查原流，避免重复加字。
            try { state = inspectTextLayerPage(L, ctx, contents, res, skipText); }
            catch (e) { why = '无法读取原页内容流，请先修复 PDF 再加文字层'; }
            if (state && state.text) why = '该页已有可提取文字';
          }
          if (why) { rep.skipped.push({ page: pageNo, why: why }); continue; }

          var m = state.ctm, det = m[0] * m[3] - m[1] * m[2];
          if (!isNum(det) || det === 0) {
            rep.skipped.push({ page: pageNo, why: '原页变换矩阵不可逆，无法定位 OCR 文字' });
            continue;
          }
          var inv = [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det,
            (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
          var rot = (((page.getRotation().angle || 0) % 360) + 360) % 360;
          if (rot % 90 !== 0) rot = 0;
          var box = visibleWH(page), basis = [[1, 0, 0, 1], [0, 1, -1, 0], [-1, 0, 0, -1], [0, -1, 1, 0]][rot / 90];
          var drawn = [], count = 0;
          for (var i = 0; i < lines.length; i++) {
            var line = lines[i];
            if (!line || typeof line.text !== 'string' || !line.text.trim() || !isNum(line.x) || !isNum(line.y) ||
                !isNum(line.w) || line.w <= 0 || !isNum(line.h) || line.h < minHeight || round4(line.h) <= 0) continue;
            // 留约 15% 的框高给基线下方；其余高度用于汉字主体。
            var point = dispRectToUser(box, rot, line.x, line.y + 0.15 * line.h, 0, 0);
            var tm = matMul(inv, basis.concat([point.x, point.y]));
            if (!tm.every(isNum)) continue;
            var show = [], hex = '', chars = 0, width = 0;
            for (var ch of line.text) {
              var gid = font.gid(ch.codePointAt(0));
              if (!gid) {
                if (missing.size < 50) missing.add(ch);
                continue;
              }
              if (!used[gid]) { used[gid] = 1; unicode[gid] = ch; }
              var code = textLayerHex(gid);
              if (unicode[gid] === ch) hex += code;
              else {
                // 只给共用 GID 的那个字符加 ActualText，避免阅读器重读整行其余字符。
                if (hex) { show.push('<' + hex + '> Tj'); hex = ''; }
                show.push('/Span << /ActualText <FEFF' + textLayerUTF16(ch) + '> >> BDC\n<' + code + '> Tj\nEMC');
              }
              chars++;
              width += font.width(gid);
            }
            if (!chars) continue;
            if (hex) show.push('<' + hex + '> Tj');
            var scale = width > 0 ? 100000 * line.w / (width * line.h) : 100;
            // 极窄的 OCR 框不把字压成零宽，仍保留整行可提取文字。
            if (!isNum(scale) || round4(scale) <= 0) scale = 100;
            drawn.push({ size: line.h, tm: tm, scale: scale, show: show.join('\n') });
            count += chars;
          }
          if (!drawn.length) { rep.skipped.push({ page: pageNo, why: '没有可写的 OCR 文字（请检查文字框和字体覆盖）' }); continue; }
          plans.push({ page: page, resources: res, contents: contents, lines: drawn });
          rep.pagesDrawn.push({ page: pageNo, lines: drawn.length, chars: count });
          rep.lines += drawn.length;
          rep.chars += count;
        }
      } finally {
        if (textDoc) await textDoc.destroy();
      }
      rep.pages = plans.length;
      rep.missingChars = Array.from(missing);
      if (!plans.length) {
        if (!opts.dryRun) { rep.bytes = input; rep.outputBytes = input.length; }
        return rep;
      }

      var subset = subsetTTF(data, used);
      var embedded = subset ? subset.data : data;
      rep.font.bytes = embedded.length;
      rep.font.glyphs = subset ? subset.kept : font.glyphs;
      rep.font.subset = !!subset;
      if (!subset) rep.check.fontFallback = '子集未能缩小字体或子集器无法处理该结构，已使用完整 TTF';
      if (opts.dryRun) return rep;

      var fontRef = embedTextLayerFont(L, ctx, font, embedded, unicode);
      var fontKey = L.PDFName.of('Font'), resourcesKey = L.PDFName.of('Resources'), contentsKey = L.PDFName.of('Contents');
      function number(v) { return String(L.PDFNumber.of(round4(v))); }
      plans.forEach(function (plan) {
        // 按页复制资源表与内容数组，避免改到其他页共享的对象。
        var resources = plan.resources ? plan.resources.clone(ctx) : ctx.obj({});
        var oldFonts = resources.lookupMaybe(fontKey, L.PDFDict);
        var fonts = oldFonts ? oldFonts.clone(ctx) : ctx.obj({});
        var key = L.PDFName.of('PTtx'), suffix = 0;
        while (fonts.has(key)) key = L.PDFName.of('PTtx' + (++suffix));
        fonts.set(key, fontRef);
        resources.set(fontKey, fonts);
        var ops = plan.lines.map(function (row) {
          return ['q', 'BT', '3 Tr', key + ' ' + number(row.size) + ' Tf', '0 Tc', '0 Tw',
            number(row.scale) + ' Tz', row.tm.map(number).join(' ') + ' Tm', row.show, 'ET', 'Q'].join('\n');
        });
        plan.contents.push(ctx.register(ctx.stream(ops.join('\n') + '\n')));
        plan.page.node.set(resourcesKey, resources);
        plan.page.node.set(contentsKey, ctx.obj(plan.contents));
      });
      rep.bytes = await doc.save({ useObjectStreams: true, updateFieldAppearances: false });
      rep.outputBytes = rep.bytes.length;
      return rep;
    },

    /* ---------- 加页码：往每页追加一条内容流，页码是真文字（可选中、可搜索），原内容流一个字节不动 ---------- */
    async pageNumbers(bytes, opts) {
      opts = opts || {};
      var fmt = String(opts.format == null ? '{n}' : opts.format);
      if (!/\{n\}|\{total\}/.test(fmt)) throw new Error('页码格式里要有 {n}（这一页的页码）或 {total}（总页数）');
      if (!/^[\x20-\x7e]*$/.test(fmt)) throw new Error('页码格式只支持 ASCII 字符（用的是内置 Helvetica），中文请改用「盖水印」');
      var POS = { bc: 1, bl: 1, br: 1, tc: 1, tl: 1, tr: 1 };
      var pos = POS[opts.position] ? opts.position : 'bc';
      var size = Number(opts.size);
      if (!isNum(size) || size <= 0) size = 10;
      size = Math.max(6, Math.min(36, size));
      var margin = Number(opts.margin);
      if (!isNum(margin) || margin < 0) margin = 28;
      margin = Math.max(0, Math.min(300, margin));
      var start = Number(opts.start);
      if (!isNum(start)) start = 1;
      start = Math.round(start);
      var col = [0.35, 0.35, 0.35];
      if (opts.color && opts.color.length === 3) {
        for (var zc = 0; zc < 3; zc++) {
          var cv = Number(opts.color[zc]);
          col[zc] = isNum(cv) ? Math.round(Math.max(0, Math.min(1, cv)) * 10000) / 10000 : 0.35;
        }
      }

      var doc = await this.load(bytes, opts);
      var L = lib();
      var ctx = doc.context;
      if (ctx.trailerInfo && ctx.trailerInfo.Encrypt && ctx.lookup(ctx.trailerInfo.Encrypt)) {
        throw new Error('这份 PDF 还带着口令，先解锁再加页码');
      }
      var input = bytesToU8(bytes);
      var pageNodes = doc.getPages();
      var total = pageNodes.length;
      var only = null, ignored = [];
      if (opts.pages && opts.pages !== 'all') {
        only = {};
        (opts.pages || []).forEach(function (p) {
          var n = Number(p);
          if (isNum(n) && n >= 1 && n <= total) only[Math.round(n)] = true;
          else ignored.push(p);
        });
      }
      var sel = [];
      for (var i = 0; i < total; i++) {
        if (only ? only[i + 1] : true) sel.push(i);
      }
      if (!sel.length) throw new Error('没有选中要加页码的页');

      var rep = {
        on: true, format: fmt, position: pos, size: size, margin: margin, start: start,
        color: col, total: total, selected: sel.length, drawn: 0, skipped: [], pages: [], ignored: ignored,
        last: start - 1, font: 'Helvetica', check: null, inputBytes: input.length, outputBytes: 0
      };
      var esc = function (s) { return s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)'); };
      var fontObj = null, opsByPage = {};
      var box = null, rot = 0;
      /* 显示坐标里的基线点 → 用户空间 Tm。四个转向各一套：
         /Rotate 90 时屏幕 x 轴指向用户 +y、屏幕 y 轴指向用户 −x，依此类推。 */
      var baseTm = function (ux, uy, r) {
        if (r === 90) return [0, 1, -1, 0, box.x0 + box.W - uy, box.y0 + ux];
        if (r === 180) return [-1, 0, 0, -1, box.x0 + box.W - ux, box.y0 + box.H - uy];
        if (r === 270) return [0, -1, 1, 0, box.x0 + uy, box.y0 + box.H - ux];
        return [1, 0, 0, 1, box.x0 + ux, box.y0 + uy];
      };
      for (var si = 0; si < sel.length; si++) {
        PT.checkCancel();
        var idx = sel[si];
        var page = pageNodes[idx];
        var pg = idx + 1;
        var num = start + si;
        var text = fmt.replace(/\{n\}/g, String(num)).replace(/\{total\}/g, String(total));
        rot = (((page.getRotation().angle || 0) % 360) + 360) % 360;
        rot = rot % 90 === 0 ? rot : 0;
        box = visibleWH(page);
        var Dw = (rot % 180) ? box.H : box.W, Dh = (rot % 180) ? box.W : box.H;
        if (!fontObj) fontObj = await doc.embedFont(L.StandardFonts.Helvetica);
        var tw = fontObj.widthOfTextAtSize(text, size);
        if (tw + margin * 2 > Dw + 0.01) {
          rep.skipped.push({ page: pg, why: '这一页太窄：一段页码 ' + Math.round(tw) + ' 磅 + 左右边距 ' + Math.round(margin) + ' 磅，页面只有 ' + Math.round(Dw) + ' 磅' });
          continue;
        }
        if (size + margin * 2 > Dh + 0.01) {
          rep.skipped.push({ page: pg, why: '这一页太矮：字号 ' + size + ' 磅 + 上下边距 ' + Math.round(margin) + ' 磅，页面只有 ' + Math.round(Dh) + ' 磅' });
          continue;
        }
        var x = pos.charAt(1) === 'l' ? margin : pos.charAt(1) === 'r' ? Dw - margin - tw : (Dw - tw) / 2;
        var y = pos.charAt(0) === 't' ? Dh - margin - size : pos.charAt(0) === 'b' ? margin : (Dh - size) / 2;
        var tm = baseTm(x, y, rot);
        var fkey = String(page.node.newFontDictionary('PTpn', fontObj.ref));
        var ops = [
          'q', 'BT', fkey + ' ' + round4(size) + ' Tf',
          round4(col[0]) + ' ' + round4(col[1]) + ' ' + round4(col[2]) + ' rg',
          round4(tm[0]) + ' ' + round4(tm[1]) + ' ' + round4(tm[2]) + ' ' + round4(tm[3]) + ' ' + round4(tm[4]) + ' ' + round4(tm[5]) + ' Tm',
          '(' + esc(text) + ') Tj', 'ET', 'Q'
        ].join('\n');
        if (!opts.dryRun) {
          var ref = ctx.register(ctx.stream(ops));
          page.node.normalizedEntries().Contents.push(ref);
        }
        opsByPage[pg] = ops;
        rep.drawn++;
        rep.last = num;
        rep.pages.push({ page: pg, num: num, text: text, x: round4(x), y: round4(y), w: round4(tw), h: size, rot: rot, pageW: round4(Dw), pageH: round4(Dh) });
      }
      if (!rep.drawn && !opts.dryRun) throw new Error('没有一页能加上页码：' + (rep.skipped[0] ? rep.skipped[0].why : '页面列表为空'));

      /* 页码标签（/PageLabels）：让阅读器页码栏、打印页码标签跟纸面上的编号对上。
         四种情况不写：按设置关了、原件已有标签（比如前言用罗马数字）、只勾了部分页、
         有页放不下（写了标签会跟纸面对不上）——都如实写 why，不假装做过。 */
      var labelPlan = { written: false, count: 0, why: '' };
      if (opts.labels === false) {
        labelPlan.why = '按设置没写页码标签';
      } else if (readLabelEntries(lib(), doc).length) {
        labelPlan.why = '原件已经有页码标签，没有覆盖';
      } else if (sel.length !== total) {
        labelPlan.why = '只勾了部分页，页码标签没写（页码只是纸面上的字）';
      } else if (rep.skipped.length) {
        labelPlan.why = '有 ' + rep.skipped.length + ' 页放不下没加，页码标签没写（免得页码栏跟纸面对不上）';
      } else if (start < 1) {
        labelPlan.why = '起始页码小于 1，页码标签只能从 1 起，没写';
      } else if (start === 1) {
        labelPlan.why = '从第 1 页开始、整份都加，阅读器里的页码栏本来就对，没写';
      } else if (opts.dryRun) {
        labelPlan.planned = true;
        labelPlan.start = start;
        labelPlan.why = '干跑只算不写';
      } else {
        var labs = [];
        for (var lz = 0; lz < total; lz++) {
          var lnum = start + lz;
          labs.push({ style: 'D', prefix: '', number: lnum, text: String(lnum) });
        }
        var wroteN = writePageLabels(doc, labs);
        labelPlan = {
          written: wroteN > 0, count: wroteN, start: start,
          first: String(start), last: String(start + total - 1), why: ''
        };
      }
      rep.labels = labelPlan;

      var outBytes = opts.dryRun ? null : await doc.save({ useObjectStreams: true });
      rep.bytes = outBytes;
      rep.outputBytes = outBytes ? outBytes.length : 0;

      /* 自查：把产物重读一遍，逐页取最后一条内容流，跟这一页写进去的那段逐字节比。
         页码有没有真的落到页上，不能只信自己刚 push 进 /Contents 的那个引用。 */
      if (outBytes && opts.verify !== false) {
        var back = await this.load(outBytes, {});
        var bp = back.getPages(), bad = 0, badPages = [];
        for (var k = 0; k < rep.pages.length; k++) {
          var rec = rep.pages[k];
          var want = opsByPage[rec.page];
          var leaf = bp[rec.page - 1];
          var conts = leaf ? leaf.node.Contents() : null;
          var lastRef = null;
          if (conts instanceof L.PDFArray) lastRef = conts.size() ? conts.get(conts.size() - 1) : null;
          else if (conts) lastRef = conts;
          var st = lastRef instanceof L.PDFRef ? back.context.lookup(lastRef) : lastRef;
          var got = st && st.contents ? String.fromCharCode.apply(null, st.contents) : null;
          /* 内容流若被压过就解一次；本工具写的是未压缩流，压过的只可能是别家产物 */
          if (got != null && got !== want && st.dict && st.dict.get(L.PDFName.of('Filter'))) {
            try { got = String.fromCharCode.apply(null, await inflateZlib(st.contents)); } catch (e) { got = null; }
          }
          if (got !== want) { bad++; if (badPages.length < 5) badPages.push(rec.page); }
        }
        rep.check = { pages: rep.pages.length, bad: bad, badPages: badPages };
        /* 标签也回读一次：首末两页的标签必须正好是起始号与起始号 + 页数 - 1 */
        if (rep.labels && rep.labels.written) {
          var lent = readLabelEntries(L, back);
          var lf = lent.length ? labelAt(lent, 0) : null;
          var ll = lent.length ? labelAt(lent, total - 1) : null;
          rep.check.labels = {
            ok: !!(lf && ll && lf.text === String(start) && ll.text === String(start + total - 1)),
            first: lf ? lf.text : null, last: ll ? ll.text : null
          };
        }
      }
      return rep;
    },

    /* ---------- 旋转页面：只改每页的 /Rotate（纸张方向），正文与标注一个字节不动 ----------
       angle 只收 90 的整数倍；mode 'add' 在当前方向上再转，'set' 直接设为该角度（0 用来复位）。
       自查回读两件事：每页的旋转值、每页 /Contents 的指纹——选中和没选中的页都必须与原件相同。 */
    async rotatePages(bytes, opts) {
      opts = opts || {};
      var raw = Number(opts.angle);
      if (!isNum(raw) || raw % 90 !== 0) {
        throw new Error('旋转角度只能是 90 的整数倍（90 / 180 / 270；0 只在「直接设为」时用来复位）');
      }
      var angle = (((raw % 360) + 360) % 360);
      var mode = opts.mode === 'set' ? 'set' : 'add';
      if (mode === 'add' && angle === 0) {
        throw new Error('在当前方向上再转 0° 等于没转；要把方向清零请把方式改成「直接设为」');
      }

      var doc = await this.load(bytes, opts);
      var L = lib();
      var ctx = doc.context;
      if (ctx.trailerInfo && ctx.trailerInfo.Encrypt && ctx.lookup(ctx.trailerInfo.Encrypt)) {
        throw new Error('这份 PDF 还带着口令，先解锁再旋转');
      }
      var input = bytesToU8(bytes);
      var pages = doc.getPages();
      var total = pages.length;
      var only = null, ignored = [];
      if (opts.pages && opts.pages !== 'all') {
        only = {};
        (opts.pages || []).forEach(function (p) {
          var n = Number(p);
          if (isNum(n) && n >= 1 && n <= total) only[Math.round(n)] = true;
          else ignored.push(p);
        });
      }
      var sel = [];
      for (var i = 0; i < total; i++) if (only ? only[i + 1] : true) sel.push(i);
      if (!sel.length) throw new Error('没有选中要旋转的页');

      /* /Contents 指纹：这一页所有内容流的「总字节数 + FNV-1a + 流条数」。
         旋转不该动正文，产物里这个指纹必须逐页与原件相同。 */
      var contentKey = function (d, page) {
        var c = page.node.Contents();
        var refs = [];
        if (c instanceof L.PDFArray) { for (var q = 0; q < c.size(); q++) refs.push(c.get(q)); }
        else if (c) refs.push(c);
        var len = 0, h = 0x811c9dc5;
        for (var q2 = 0; q2 < refs.length; q2++) {
          var st = refs[q2] instanceof L.PDFRef ? d.context.lookup(refs[q2]) : refs[q2];
          var u8 = st && st.contents ? st.contents : null;
          if (!u8) continue;
          len += u8.length;
          for (var b = 0; b < u8.length; b++) { h ^= u8[b]; h = Math.imul(h, 0x01000193) >>> 0; }
        }
        return len + ':' + h.toString(16) + ':' + refs.length;
      };
      var beforeKeys = [], beforeRot = [], repPages = [];
      for (var j = 0; j < total; j++) {
        beforeKeys.push(contentKey(doc, pages[j]));
        var before = ((((pages[j].getRotation().angle || 0) % 360) + 360) % 360);
        beforeRot.push(before);
        if (!only || only[j + 1]) {
          var after = mode === 'set' ? angle : ((before + angle) % 360);
          repPages.push({ page: j + 1, before: before, after: after });
        }
      }
      var changed = 0;
      for (var c2 = 0; c2 < repPages.length; c2++) if (repPages[c2].before !== repPages[c2].after) changed++;
      if (!changed) {
        throw new Error('选中的 ' + sel.length + ' 页本来就是这个方向（' + (repPages[0] ? repPages[0].after : angle) + '°），没有可改的');
      }
      if (!opts.dryRun) {
        for (var k = 0; k < repPages.length; k++) {
          if (repPages[k].before === repPages[k].after) continue;
          pages[repPages[k].page - 1].setRotation(L.degrees(repPages[k].after));
        }
      }

      var rep = {
        on: true, angle: angle, mode: mode, modeText: mode === 'set' ? '直接设为' : '在当前方向上再转',
        total: total, selected: sel.length, changed: changed, unchanged: repPages.length - changed,
        pages: repPages, ignored: ignored, inputBytes: input.length, outputBytes: 0, bytes: null, check: null
      };
      if (opts.dryRun) return rep;

      var outBytes = await doc.save({ useObjectStreams: true });
      rep.bytes = outBytes;
      rep.outputBytes = outBytes.length;

      if (opts.verify !== false) {
        var back = await this.load(outBytes, {});
        var bp = back.getPages(), rotBad = 0, rotBadPages = [], contentBad = 0, contentBadPages = [];
        var want = {};
        for (var w = 0; w < repPages.length; w++) want[repPages[w].page] = repPages[w].after;
        for (var z = 0; z < bp.length; z++) {
          var pgNo = z + 1;
          var cur = ((((bp[z].getRotation().angle || 0) % 360) + 360) % 360);
          var wantRot = want[pgNo] != null ? want[pgNo] : beforeRot[z];
          if (cur !== wantRot) { rotBad++; if (rotBadPages.length < 5) rotBadPages.push(pgNo); }
          if (contentKey(back, bp[z]) !== beforeKeys[z]) { contentBad++; if (contentBadPages.length < 5) contentBadPages.push(pgNo); }
        }
        rep.check = {
          pages: bp.length, rotBad: rotBad, rotBadPages: rotBadPages,
          contentBad: contentBad, contentBadPages: contentBadPages
        };
      }
      return rep;
    },

    /* ---------- 盖水印：整份只嵌一张透明 PNG，逐页反复贴（平铺或单个），正文一个字节不动 ---------- */
    async watermark(bytes, opts) {
      opts = opts || {};
      var kind = opts.kind === 'image' ? 'image' : 'text';
      var text = String(opts.text == null ? '' : opts.text).replace(/^\s+|\s+$/g, '');
      if (kind === 'text' && !text) throw new Error('要先填上水印上的字');
      var imgIn = null;
      if (kind === 'image') {
        imgIn = bytesToU8(opts.image);
        if (!imgIn.length) throw new Error('要先选一张水印图片');
      }
      var style = opts.style === 'single' ? 'single' : 'tile';
      var size = Number(opts.size);
      if (!isNum(size) || size <= 0) size = style === 'single' ? 44 : 16;
      size = Math.max(4, Math.min(600, size));
      var widthPt = Number(opts.width);
      if (!isNum(widthPt) || widthPt <= 0) widthPt = style === 'single' ? 260 : 120;
      widthPt = Math.max(4, Math.min(1200, widthPt));
      var angle = Number(opts.angle);
      if (!isNum(angle)) angle = style === 'single' ? 0 : 30;
      angle = ((angle % 360) + 360) % 360;
      var op = Number(opts.opacity);
      if (!isNum(op)) op = 0.16;
      op = Math.max(0.02, Math.min(1, op));
      var gap = Number(opts.gap);
      if (!isNum(gap)) gap = 24;
      gap = Math.max(0, Math.min(600, gap));
      var margin = Number(opts.margin);
      if (!isNum(margin)) margin = 10;
      margin = Math.max(0, Math.min(300, margin));
      var col = [120, 120, 120];
      if (opts.color && opts.color.length === 3) {
        for (var zc = 0; zc < 3; zc++) { var cv2 = Number(opts.color[zc]); col[zc] = isNum(cv2) ? Math.round(Math.max(0, Math.min(255, cv2))) : 120; }
      }
      var POS = { c: 1, tl: 1, tr: 1, bl: 1, br: 1 };
      var pos = POS[opts.pos] ? opts.pos : 'c';
      /* 层：默认压在正文上面（前景）；back 垫到正文下面，扫描件上不挡字 */
      var layer = opts.layer === 'back' ? 'back' : 'fore';

      var doc = await this.load(bytes, opts);
      var L = lib();
      var ctx = doc.context;
      if (ctx.trailerInfo && ctx.trailerInfo.Encrypt && ctx.lookup(ctx.trailerInfo.Encrypt)) {
        throw new Error('这份 PDF 还带着口令，先解锁再盖水印');
      }
      var input = bytesToU8(bytes);
      var pageNodes = doc.getPages();
      var total = pageNodes.length;
      /* 逐页变化：文字里写 {n} 就是这一页的页码、{total} 是总页数。
         不另设开关——写了占位符就是要它按页变，没写就还是整份一张；
         真要印字面的花括号传 vary:false。图片水印没有字，占位符不生效。 */
      var vary = kind === 'text' && opts.vary !== false && /\{n\}|\{total\}/.test(text);
      var pageText = function (pg) {
        if (!vary) return text;
        return text.replace(/\{n\}/g, String(pg)).replace(/\{total\}/g, String(total));
      };
      var only = null;
      if (opts.pages && opts.pages !== 'all') {
        only = {};
        (opts.pages || []).forEach(function (p) { only[Number(p)] = true; });
      }
      var logo = null;
      if (kind === 'image') logo = await decodeImage(imgIn);
      var unit = kind === 'image' ? '图' : '条';
      var mark = {
        kind: kind, label: kind === 'image' ? String(opts.imageName || '所选图片') : text,
        text: kind === 'image' ? '' : text,
        style: style, pos: pos, layer: layer, size: kind === 'image' ? widthPt : size, angle: angle, opacity: op, gap: gap, margin: margin,
        color: col, placed: 0, marked: 0, tooBig: 0, perPage: [], skipped: [],
        stripW: 0, stripH: 0, imageObjects: 0, orientations: 0, check: null,
        widthPt: kind === 'image' ? widthPt : 0, srcW: logo ? logo.width : 0, srcH: logo ? logo.height : 0,
        pxW: 0, pxH: 0, pngKb: 0, rasters: [],
        /* vary.on=false 时 variants 为空、perPage[].text 不报，行为与轮 14 完全一致 */
        vary: { on: vary, template: vary ? text : '', unique: 0 }, variants: []
      };
      var strips = {}, rotSeen = {}, expectPage = {};
      for (var i = 0; i < total; i++) {
        var pg = i + 1;
        if (only && !only[pg]) { mark.skipped.push({ page: pg, why: '这页没勾，没盖' }); continue; }
        PT.checkCancel();
        var page = pageNodes[i];
        var rot = (((page.getRotation().angle || 0) % 360) + 360) % 360;
        var m = visibleWH(page);
        var Dw = (rot % 180) ? m.H : m.W, Dh = (rot % 180) ? m.W : m.H;
        /* 逐页变化时这一页的字不一样，缓存键要带上字本身，否则第 2 页会复用第 1 页那张 */
        var ptext = kind === 'text' ? pageText(pg) : '';
        var skey = rot + '|' + (vary ? ptext : '');
        var strip = strips[skey];
        if (!strip) {
          /* 每种页面转向各烘一张：绝大多数文档只有一种转向，那就还是「整份只嵌一张图」；
             混着转向的件多嵌一张，也不能让旋转页上的水印躺倒。
             逐页变化时同一转向的每种文字各烘一张，页数多时图会跟着多（如实记在 imageObjects）。 */
          var r0 = kind === 'image'
            ? await rasterLogo(logo, op, angle, widthPt, rot)
            : await rasterStrip(ptext, angle, op, col, size, rot);
          strip = strips[skey] = { w: r0.w, h: r0.h, png: r0.png, img: null, pxW: r0.pxW || 0, pxH: r0.pxH || 0, text: ptext };
          /* 面板报的「烘成多少像素」报第一种转向那张（旋转页那张是它的转置，见 rasters）；
             逐页变化时它只是第 1 个变体，每一页各自的尺寸见 variants / perPage */
          if (mark.orientations === 0) {
            mark.stripW = r0.w; mark.stripH = r0.h;
            mark.pxW = strip.pxW; mark.pxH = strip.pxH;
            mark.pngKb = Math.round(r0.png.length / 1024 * 10) / 10;
          }
          if (!rotSeen[rot]) {
            rotSeen[rot] = true;
            mark.orientations++;
            mark.rasters.push({ rot: rot, pxW: strip.pxW, pxH: strip.pxH });
          }
          if (vary) {
            mark.vary.unique++;
            mark.variants.push({ text: ptext, rot: rot, pxW: strip.pxW, pxH: strip.pxH, pngKb: Math.round(r0.png.length / 1024 * 10) / 10 });
          }
        }
        var w = strip.w, h = strip.h;
        var slots = [];
        if (style === 'single') {
          if (w + margin > Dw || h + margin > Dh) {
            var e0 = { page: pg, tiles: 0, why: '这一页放不下这么大的水印（' + unit + ' ' + Math.round(w) + '×' + Math.round(h) + ' 磅，页面 ' + Math.round(Dw) + '×' + Math.round(Dh) + ' 磅），没盖' };
            if (vary) e0.text = ptext;
            mark.tooBig++; mark.perPage.push(e0);
            continue;
          }
          var ax = pos === 'c' ? (Dw - w) / 2 : (pos === 'tl' || pos === 'bl') ? margin : Dw - margin - w;
          var ay = pos === 'c' ? (Dh - h) / 2 : (pos === 'bl' || pos === 'br') ? margin : Dh - margin - h;
          slots.push([ax, ay]);
        } else {
          var cols = Math.floor((Dw - margin * 2 + gap) / (w + gap));
          var rows = Math.floor((Dh - margin * 2 + gap) / (h + gap));
          if (cols < 1 || rows < 1) {
            var e1 = { page: pg, tiles: 0, why: '这一页放不下哪怕一块水印（' + unit + ' ' + Math.round(w) + '×' + Math.round(h) + ' 磅，页面 ' + Math.round(Dw) + '×' + Math.round(Dh) + ' 磅），没盖' };
            if (vary) e1.text = ptext;
            mark.tooBig++; mark.perPage.push(e1);
            continue;
          }
          var x0 = margin + (Dw - margin * 2 - (cols * (w + gap) - gap)) / 2;
          var y0 = margin + (Dh - margin * 2 - (rows * (h + gap) - gap)) / 2;
          for (var rr = 0; rr < rows; rr++) {
            for (var cc = 0; cc < cols; cc++) slots.push([x0 + cc * (w + gap), y0 + rr * (h + gap)]);
          }
        }
        var backRects = [];
        for (var s = 0; s < slots.length; s++) {
          if (opts.dryRun) continue;
          /* 确认这页真要画了才嵌：一页也放不下时不该在文件里留一张没人用的图 */
          if (!strip.img) { strip.img = await doc.embedPng(strip.png); mark.imageObjects++; }
          var rct = dispRectToUser(m, rot, slots[s][0], slots[s][1], w, h);
          if (layer === 'back') backRects.push(rct);
          else page.drawImage(strip.img, rct);
        }
        if (backRects.length) prependBackLayer(page, doc, strip.img, backRects);
        /* 自查要按「这一页实际烘出来的那张」去认，逐页变化时同一个转向的图尺寸也可能不同 */
        expectPage[pg] = [strip.pxW, strip.pxH];
        mark.placed += slots.length;
        mark.marked++;
        var rec = { page: pg, tiles: slots.length };
        if (vary) rec.text = ptext;
        mark.perPage.push(rec);
      }
      if (logo && logo.close) logo.close();
      var outBytes = opts.dryRun ? null : await doc.save({ useObjectStreams: true });
      /* 自查：把产物重读一遍，逐页确认「这一页的资源里确实挂着这张水印图」。
         盖不住就报出来——画调用有没有生效，不该只信我们自己那一趟循环。
         认图靠的不再是「页上有没有图片」：每一页烘出来的那张水印图各有一个像素尺寸，
         按这一页应有的尺寸去找，原件本来就带图的页（夹具第 3 页）才蒙混不过去。
         逐页变化时同一个转向的图尺寸也可能不同，所以认的是「这一页那张」，不是「这个转向那张」。 */
      if (outBytes && opts.verify !== false) {
        var back = await this.load(outBytes, {});
        var bp = back.getPages(), miss = 0;
        var pnum = function (v) {
          if (typeof v === 'number') return isFinite(v) ? v : null;
          if (!v) return null;
          if (isNum(v.number)) return v.number;
          if (typeof v.asNumber === 'function') { var n1 = v.asNumber(); if (isNum(n1)) return n1; }
          var f = parseFloat(String(v));
          return isNaN(f) ? null : f;
        };
        for (var k = 0; k < bp.length; k++) {
          var want = 0;
          mark.perPage.forEach(function (x) { if (x.page === k + 1) want = x.tiles; });
          if (!want) continue;
          var res2 = bp[k].node.Resources();
          var xs = res2 ? res2.lookup(L.PDFName.of('XObject')) : null;
          var dim = expectPage[k + 1] || null;
          var found = 0;
          if (!dim) { miss++; continue; }
          /* 这里的字典没有 size()，只有 keys()——按 keys 数（上一版拿 size 当闸门，整段没跑，
             五页全报「没挂上图片」，是自己把自己冤枉了） */
          if (xs && typeof xs.keys === 'function') {
            var nm = xs.keys();
            for (var z = 0; z < nm.length; z++) {
              var o = xs.lookup(nm[z]);
              if (!o || !o.dict || String(o.dict.get(L.PDFName.of('Subtype')) || '') !== '/Image') continue;
              var iw = pnum(o.dict.get(L.PDFName.of('Width')));
              var ih = pnum(o.dict.get(L.PDFName.of('Height')));
              if (!dim || (iw === dim[0] && ih === dim[1])) found++;
            }
          }
          if (!found) miss++;
        }
        mark.check = { pages: bp.length, missed: miss };
      }
      return {
        bytes: outBytes, mark: mark, pages: total,
        inputBytes: input.length, outputBytes: outBytes ? outBytes.length : 0
      };
    }
  };

  /* ---------- pdf.js：预览、书签、取词 ---------- */

  var PDFJS = {
    ensure: function () {
      if (!pdfjsLib) throw new Error('pdf.js 未加载');
      return pdfjsLib;
    },
    /* opts 覆盖上面这份默认值：命令行传 verbosity:0，pdf.js 缺标准字体数据时的
       Warning 就不会打到 stdout 把 --json 的报告搅乱 */
    async open(data, opts) {
      var J = this.ensure();
      var task = J.getDocument(Object.assign({
        data: bytesToU8(data),
        cMapUrl: undefined,
        disableFontFace: false,
        isEvalSupported: false
      }, opts || {}));
      return await task.promise;
    },
    async outline(doc) {
      var tree = await doc.getOutline();
      if (!tree || !tree.length) return [];
      var out = [];
      async function walk(items, level) {
        for (var i = 0; i < items.length; i++) {
          var it = items[i];
          var page = null;
          try {
            var dest = it.dest;
            if (typeof dest === 'string') dest = await doc.getDestination(dest);
            if (dest && dest[0]) page = (await doc.getPageIndex(dest[0])) + 1;
          } catch (e) { /* 跳转目标解析失败：跳过该书签 */ }
          if (page) out.push({ title: (it.title || '').trim(), level: level, page: page });
          if (it.items && it.items.length) await walk(it.items, level + 1);
        }
      }
      await walk(tree, 1);
      return out;
    },
    /* 取一页文字：按 hasEOL 断行，导出的文字稿才有段落感；
       同一行内的文字块之间补一个空格，避免「标题」「页码」粘在一起。
       关键词匹配两边都会去掉空白，所以加换行不影响命中。 */
    async pageText(doc, pageNumber) {
      var page = await doc.getPage(pageNumber);
      var tc = await page.getTextContent();
      var lines = [], cur = '';
      for (var i = 0; i < tc.items.length; i++) {
        var it = tc.items[i];
        var s = it.str || '';
        if (s) cur += (cur ? ' ' : '') + s;
        if (it.hasEOL) { if (cur) { lines.push(cur); cur = ''; } }
      }
      if (cur) lines.push(cur);
      page.cleanup();
      return lines.join('\n').replace(/\n{3,}/g, '\n\n');
    },
    /* 取一页的文字块原样（pdf.js 解出来的，按内容流顺序）。
       「页面抹字」要先知道第 n 个文字块是什么，才能把删除落到第 n 个操作数上。 */
    async allText(doc, onProgress) {
      var n = doc.numPages, texts = [];
      for (var i = 1; i <= n; i++) {
        PT.checkCancel();
        texts.push(await this.pageText(doc, i));
        if (onProgress) onProgress(i, n);
        if (i % 15 === 0) await new Promise(function (r) { setTimeout(r, 0); });
      }
      return texts;
    },
    async renderToCanvas(doc, pageNumber, canvas, maxWidth) {
      var page = await doc.getPage(pageNumber);
      var vp0 = page.getViewport({ scale: 1 });
      var scale = Math.max(0.1, (maxWidth || 220) / vp0.width);
      var vp = page.getViewport({ scale: scale });
      canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
      var ctx = canvas.getContext('2d', { alpha: false });
      // 用 print 意图：它不依赖 requestAnimationFrame，窗口被遮挡/最小化时也能画完
      await page.render({ canvasContext: ctx, viewport: vp, intent: 'print' }).promise;
      page.cleanup();
      return { width: canvas.width, height: canvas.height, vw: vp0.width, vh: vp0.height };
    },
    /* 只画「显示坐标里的一块矩形」：rect = {x, y, w, h, scale}，x/y 是这块矩形在这页
       自己显示坐标（pt，原点左上）里的位置。两页各自算出的同一块纸面会落在同样的
       像素格子上，所以尺寸不同的两页也能逐像素比（裁边前后核对靠这条）。 */
    async renderRectToCanvas(doc, pageNumber, canvas, rect) {
      var page = await doc.getPage(pageNumber);
      var vp = page.getViewport({ scale: rect.scale });
      canvas.width = Math.max(1, Math.round(rect.w * rect.scale));
      canvas.height = Math.max(1, Math.round(rect.h * rect.scale));
      var ctx = canvas.getContext('2d', { alpha: false });
      await page.render({
        canvasContext: ctx, viewport: vp, intent: 'print',
        transform: [1, 0, 0, 1, -rect.x * rect.scale, -rect.y * rect.scale]
      }).promise;
      page.cleanup();
      return { width: canvas.width, height: canvas.height };
    },
    // 判断整页是否接近纯白（扫描件里的空白分隔页）
    async isBlank(doc, pageNumber, inkRatio) {
      var off = (typeof document !== 'undefined') ? document.createElement('canvas') : null;
      if (!off) return false;
      var info = await this.renderToCanvas(doc, pageNumber, off, 90);
      var ctx = off.getContext('2d');
      var d = ctx.getImageData(0, 0, info.width, info.height).data;
      var dark = 0, n = d.length / 4;
      for (var i = 0; i < d.length; i += 4) {
        if (d[i] < 235 || d[i + 1] < 235 || d[i + 2] < 235) dark++;
      }
      return (dark / n) < (inkRatio == null ? 0.004 : inkRatio);
    },

    /* 「自动贴边」用：离屏渲染一页，找出有内容的范围，换算成**显示方向**的四边留白（pt）。
       整页空白返回 null —— 空白页没有边界可言，宁可什么都不裁。 */
    async inkMargins(doc, pageNumber, renderWidth, pad) {
      var off = (typeof document !== 'undefined') ? document.createElement('canvas') : null;
      if (!off) return null;
      var info = await this.renderToCanvas(doc, pageNumber, off, renderWidth || 800);
      var d = off.getContext('2d').getImageData(0, 0, info.width, info.height).data;
      var w = info.width, h = info.height;
      var x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
      for (var i = 0; i < d.length; i += 4) {
        if (d[i] > 245 && d[i + 1] > 245 && d[i + 2] > 245) continue;
        var x = (i / 4) % w, y = (i / 4) / w | 0;
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
      if (x1 < 0) return null;
      var page = await doc.getPage(pageNumber);
      var vp = page.getViewport({ scale: 1 });   // 已按 /Rotate 换过轴的显示尺寸（pt）
      page.cleanup();
      var sx = vp.width / w, sy = vp.height / h, p = pad == null ? 3 : pad;
      return {
        l: Math.max(0, x0 * sx - p), t: Math.max(0, y0 * sy - p),
        r: Math.max(0, (w - x1 - 1) * sx - p), b: Math.max(0, (h - y1 - 1) * sy - p),
        dw: vp.width, dh: vp.height
      };
    }
  };
  PT.pdfjs = PDFJS;

  if (typeof module !== 'undefined' && module.exports) module.exports = PT.pdf;
})(typeof window !== 'undefined' ? window : globalThis);
