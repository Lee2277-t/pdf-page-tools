/* Word(docx) 引擎：在 OOXML 包内按分页边界重组正文，其余部件原样保留 */
(function (global) {
  'use strict';
  var PT = (global.PT = global.PT || {});
  var W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  var R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  var XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n';

  function Z() { if (!global.JSZip) throw new Error('JSZip 未加载'); return global.JSZip; }
  function ln(node) { return node && node.localName ? node.localName : ''; }
  function attr(node, name) {
    return node.getAttributeNS(W, name) || node.getAttribute('w:' + name) || '';
  }
  function parseXml(text) {
    var d = new DOMParser().parseFromString(text, 'application/xml');
    if (d.getElementsByTagName('parsererror').length) throw new Error('XML 解析失败');
    return d;
  }
  async function readText(z, path) {
    var f = z.file(path);
    return f ? await f.async('string') : null;
  }

  /* ---------- 块级元素分析 ---------- */

  // 两类分页信号：Word 排版后写回的 lastRenderedPageBreak（渲染标记）与作者手写的硬分页（分页符/段前分页/分节符）
  function countLrpb(node) { return node.getElementsByTagNameNS(W, 'lastRenderedPageBreak').length; }
  function countHard(node) {
    var n = 0, i;
    var brs = node.getElementsByTagNameNS(W, 'br');
    for (i = 0; i < brs.length; i++) if (attr(brs[i], 'type') === 'page') n++;
    var sects = node.getElementsByTagNameNS(W, 'sectPr');
    for (i = 0; i < sects.length; i++) {
      var t = sects[i].getElementsByTagNameNS(W, 'type');
      var kind = t.length ? attr(t[0], 'val') : 'nextPage';
      if (kind !== 'continuous') n++;
    }
    if (hasPageBreakBefore(node)) n++;
    return n;
  }

  function directChild(node, name) {
    for (var i = 0; i < node.childNodes.length; i++) {
      var c = node.childNodes[i];
      if (c.nodeType === 1 && ln(c) === name) return c;
    }
    return null;
  }

  function hasPageBreakBefore(p) {
    var pPr = directChild(p, 'pPr');
    return !!(pPr && pPr.getElementsByTagNameNS(W, 'pageBreakBefore').length);
  }

  // 标题级别：优先 outlineLvl，其次 pStyle（样式 id 或样式名里带 1~9）
  function headingLevel(p, styleNames) {
    var pPr = directChild(p, 'pPr');
    if (!pPr) return null;
    var ol = pPr.getElementsByTagNameNS(W, 'outlineLvl');
    if (ol.length) {
      var v = parseInt(attr(ol[0], 'val'), 10);
      if (!isNaN(v) && v >= 0 && v <= 8) return v + 1;
    }
    var st = pPr.getElementsByTagNameNS(W, 'pStyle');
    if (st.length) {
      var id = attr(st[0], 'val');
      var name = (styleNames && styleNames[id]) || id || '';
      var m = /^(?:Heading|heading|标题|标题|Title)?\s*([1-9])\b/.exec(name);
      if (m) return parseInt(m[1], 10);
      if (/^\d$/.test(id)) return parseInt(id, 10);
      if (/^(标题|Heading|Title)$/i.test(name)) return 1;
    }
    return null;
  }

  function blockText(node) {
    var ts = node.getElementsByTagNameNS(W, 't'), s = '';
    for (var i = 0; i < ts.length; i++) s += (ts[i].textContent || '') + ' ';
    return s.replace(/\s+/g, ' ').trim();
  }

  function stripMarkers(node, mode) {
    if (mode !== 'hard') {
      var list = node.getElementsByTagNameNS(W, 'lastRenderedPageBreak');
      for (var i = list.length - 1; i >= 0; i--) if (list[i].parentNode) list[i].parentNode.removeChild(list[i]);
    }
    if (mode !== 'rendered') {
      var brs = node.getElementsByTagNameNS(W, 'br');
      for (var j = brs.length - 1; j >= 0; j--) {
        if (attr(brs[j], 'type') === 'page' && brs[j].parentNode) brs[j].parentNode.removeChild(brs[j]);
      }
    }
  }

  /* 块开头的分页标记属于“下一页开始”，不能算在上一页里 */
  function leadingMarkerNodes(node) {
    var found = [], stop = false;
    function walk(n) {
      if (stop) return;
      for (var i = 0; i < n.childNodes.length && !stop; i++) {
        var c = n.childNodes[i];
        if (c.nodeType !== 1) continue;
        var name = ln(c);
        if (name === 'lastRenderedPageBreak') { found.push(c); continue; }
        if (name === 'pPr' || name === 'rPr' || name === 'trPr' || name === 'tcPr') { walk(c); continue; }
        if (name === 't') { if ((c.textContent || '').trim()) stop = true; continue; }
        if (name === 'br' || name === 'tab' || name === 'sym' || name === 'drawing' ||
            name === 'pict' || name === 'object' || name === 'noBreakHyphen') { stop = true; continue; }
        walk(c);
      }
    }
    walk(node);
    return found;
  }

  /* 输出为「一页一份」时，页边界上的分页符必须去掉，否则 Word 会多出一张空白页。
     返回 false 表示这个段落原本只是个“分页符容器”，清空后应整段丢弃。 */
  function stripPageBreaks(node) {
    var hadBreak = false;
    var lr = node.getElementsByTagNameNS(W, 'lastRenderedPageBreak');
    for (var i = lr.length - 1; i >= 0; i--) if (lr[i].parentNode) { lr[i].parentNode.removeChild(lr[i]); hadBreak = true; }
    var brs = node.getElementsByTagNameNS(W, 'br');
    for (var j = brs.length - 1; j >= 0; j--) {
      if (attr(brs[j], 'type') === 'page' && brs[j].parentNode) { brs[j].parentNode.removeChild(brs[j]); hadBreak = true; }
    }
    var pb = node.getElementsByTagNameNS(W, 'pageBreakBefore');
    for (var k = pb.length - 1; k >= 0; k--) if (pb[k].parentNode) { pb[k].parentNode.removeChild(pb[k]); hadBreak = true; }
    if (!hadBreak || ln(node) !== 'p') return true;
    var ts = node.getElementsByTagNameNS(W, 't'), text = '';
    for (var t = 0; t < ts.length; t++) text += ts[t].textContent || '';
    if (text.trim()) return true;
    var vis = ['drawing', 'pict', 'object', 'tab'];
    for (var v = 0; v < vis.length; v++) {
      if (node.getElementsByTagNameNS(W, vis[v]).length) return true;
    }
    return false;
  }

  /* 只保留这一份正文引用到的图片/音视频，避免每份都背着整包媒体 */
  function resolveRelPath(base, target) {
    var t = target.replace(/\\/g, '/');
    if (t.charAt(0) === '/') return t.replace(/^\/+/, '');
    var segs = (base + t).split('/'), out = [];
    for (var i = 0; i < segs.length; i++) {
      if (!segs[i] || segs[i] === '.') continue;
      if (segs[i] === '..') out.pop(); else out.push(segs[i]);
    }
    return out.join('/');
  }

  async function pruneDocumentMedia(z, documentXml) {
    var relsPath = 'word/_rels/document.xml.rels';
    var relsText = await readText(z, relsPath);
    if (!relsText) return;
    var doc = parseXml(documentXml), used = {}, i;
    var els = doc.getElementsByTagName('*');
    for (i = 0; i < els.length; i++) {
      var attrs = els[i].attributes || [];
      for (var a = 0; a < attrs.length; a++) {
        if (attrs[a].namespaceURI === R || /^r:/.test(attrs[a].name)) used[attrs[a].value] = true;
      }
    }

    var anyR = /r:(embed|id|link)=/.test(documentXml);
    if (!Object.keys(used).length && anyR) return; // 关系 id 没解析出来时宁可不剪

    var rd = parseXml(relsText);
    var rels = [].slice.call(rd.documentElement.childNodes).filter(function (n) { return n.nodeType === 1 && ln(n) === 'Relationship'; });
    var changed = false;
    for (i = 0; i < rels.length; i++) {
      var rel = rels[i], id = rel.getAttribute('Id'), target = rel.getAttribute('Target') || '';
      var type = rel.getAttribute('Type') || '';
      if (rel.getAttribute('TargetMode') === 'External' || used[id]) continue;
      var isMedia = /(^|\/)media\//i.test(target) || /\/(image|video|audio|media)$/.test(type);
      if (isMedia) { rd.documentElement.removeChild(rel); changed = true; }
    }
    if (changed) z.file(relsPath, XML_DECL + new XMLSerializer().serializeToString(rd.documentElement));

    var referenced = {};
    var names = Object.keys(z.files);
    for (i = 0; i < names.length; i++) {
      var p = names[i];
      if (!/_rels\/[^/]+\.rels$/.test(p) || (z.files[p] && z.files[p].dir)) continue;
      var owner = p === '_rels/.rels' ? '' : p.replace(/_rels\/([^/]+)\.rels$/, '$1');
      var base = owner.indexOf('/') >= 0 ? owner.slice(0, owner.lastIndexOf('/') + 1) : '';
      var text = await readText(z, p);
      if (!text) continue;
      var d = parseXml(text), rs = d.getElementsByTagName('Relationship');
      for (var k = 0; k < rs.length; k++) {
        if (rs[k].getAttribute('TargetMode') === 'External') continue;
        var resolved = resolveRelPath(base, rs[k].getAttribute('Target') || '');
        if (/^word\/media\//.test(resolved)) referenced[resolved] = true;
      }
    }
    for (i = 0; i < names.length; i++) {
      var mp = names[i];
      if (/^word\/media\//.test(mp) && !referenced[mp] && z.file(mp)) z.remove(mp);
    }
  }

  /* 在分页标记处把段落/表格切开成多块（表格按行切，段落按顶层 run 切） */
  function splitAtMarkers(block, counter, mode) {
    var kids = [], i;
    for (i = 0; i < block.childNodes.length; i++) if (block.childNodes[i].nodeType === 1) kids.push(block.childNodes[i]);
    var isTable = ln(block) === 'tbl';
    var pPr = !isTable && ln(kids[0] || {}) === 'pPr' ? kids[0] : null;
    var units = isTable ? kids.filter(function (n) { return ln(n) === 'tr'; })
                        : (pPr ? kids.slice(1) : kids);
    if (units.length < 2) return [block];
    var groups = [[]], g = 0;
    for (i = 0; i < units.length; i++) {
      groups[g].push(units[i]);
      if (counter(units[i]) > 0 && i < units.length - 1) { groups.push([]); g++; }
    }
    if (groups.length < 2) return [block];
    var res = [];
    for (i = 0; i < groups.length; i++) {
      if (!groups[i].length) continue;
      var nb = block.cloneNode(false);
      if (isTable) {
        for (var k = 0; k < kids.length; k++) if (ln(kids[k]) !== 'tr') nb.appendChild(kids[k].cloneNode(true));
        // 跨页表格在每一段都重复表头行，读起来更完整
        var headerRows = groups[0].filter(function (tr) {
          var trPr = directChild(tr, 'trPr');
          return trPr && trPr.getElementsByTagNameNS(W, 'tblHeader').length;
        });
        if (i > 0) headerRows.forEach(function (tr) { nb.appendChild(tr.cloneNode(true)); });
      } else if (pPr) nb.appendChild(pPr.cloneNode(true));
      for (var j = 0; j < groups[i].length; j++) {
        var cl = groups[i][j].cloneNode(true);
        stripMarkers(cl, mode);
        nb.appendChild(cl);
      }
      res.push(nb);
    }
    return res.length ? res : [block];
  }

  PT.docx = {
    /* 解析正文 → 块列表（含估算页码、标题级别、文本摘要） */
    async inspect(buf, opt) {
      opt = opt || {};
      var z = await Z().loadAsync(buf);
      var xmlText = await readText(z, 'word/document.xml');
      if (!xmlText) throw new Error('不是有效的 .docx（包里缺少 word/document.xml）');
      var doc = parseXml(xmlText);
      var body = doc.getElementsByTagNameNS(W, 'body')[0];
      if (!body) throw new Error('文档缺少 w:body');

      var styleNames = {};
      var stylesText = await readText(z, 'word/styles.xml');
      if (stylesText) {
        try {
          var sd = parseXml(stylesText);
          var ss = sd.getElementsByTagNameNS(W, 'style');
          for (var s = 0; s < ss.length; s++) {
            var id = attr(ss[s], 'styleId');
            var nm = ss[s].getElementsByTagNameNS(W, 'name');
            if (id && nm.length) styleNames[id] = (nm[0].getAttributeNS(W, 'val') || '') + '';
          }
        } catch (e) {}
      }

      var kids = [], sectPr = null, blocks = [];
      for (var i = 0; i < body.childNodes.length; i++) if (body.childNodes[i].nodeType === 1) kids.push(body.childNodes[i]);
      for (i = 0; i < kids.length; i++) {
        if (ln(kids[i]) === 'sectPr') { sectPr = kids[i]; continue; }
        blocks.push(kids[i]);
      }

      // 两种分页信号取其一：有渲染标记就只认渲染标记（它会与手写分页符重复，叠加会多算页数）
      var lrpbTotal = body.getElementsByTagNameNS(W, 'lastRenderedPageBreak').length;
      var hardTotal = 0;
      for (i = 0; i < blocks.length; i++) hardTotal += countHard(blocks[i]);
      var useRendered = opt.useRendered !== false && lrpbTotal > 0;
      var counter = useRendered ? countLrpb : countHard;
      var split = !!opt.splitAtBreak;
      var page = 1, rows = [];
      for (i = 0; i < blocks.length; i++) {
        var b = blocks[i];
        var leadNodes = useRendered ? leadingMarkerNodes(b) : [];
        var lead = leadNodes.length;
        // 开头的标记直接挪走：这段内容本身已经属于下一页
        leadNodes.forEach(function (n) { if (n.parentNode) n.parentNode.removeChild(n); });
        var mk = counter(b);
        var pieces = (split && mk > 0) ? splitAtMarkers(b, counter, useRendered ? 'rendered' : 'hard') : [b];
        for (var q = 0; q < pieces.length; q++) {
          var txt = blockText(pieces[q]);
          rows.push({
            node: pieces[q], page: page + lead + q, kind: ln(pieces[q]),
            heading: ln(pieces[q]) === 'p' ? headingLevel(pieces[q], styleNames) : null,
            hasSect: ln(pieces[q]) === 'p' && b.getElementsByTagNameNS(W, 'sectPr').length > 0,
            text: PT.shortTitle(txt, 70), fullText: txt
          });
        }
        page += lead + mk;
      }

      var media = [];
      Object.keys(z.files).forEach(function (p) { if (/^word\/media\//.test(p)) media.push(p); });

      return {
        zip: z, doc: doc, body: body, sectPr: sectPr, rows: rows, styleNames: styleNames,
        pageCount: Math.max(page, 1), blockCount: blocks.length,
        lrpbTotal: lrpbTotal, hardTotal: hardTotal,
        signal: useRendered ? 'rendered' : 'hard', media: media,
        hasRenderedInfo: lrpbTotal > 0
      };
    },

    /* 策略 → 分组（每组是若干块的集合） */
    async plan(info, mode, opts) {
      opts = opts || {};
      var rows = info.rows, groups = [], i, k;
      function ng(label, page0) { groups.push({ rows: [], label: label || '', page: page0 }); }
      var byPage = {};
      for (i = 0; i < rows.length; i++) (byPage[rows[i].page] = byPage[rows[i].page] || []).push(rows[i]);
      var pages = Object.keys(byPage).map(Number).sort(function (a, b) { return a - b; });

      if (mode === 'rendered_page') {
        for (i = 0; i < pages.length; i++) { ng('第' + pages[i] + '页', pages[i]); groups[groups.length - 1].rows = byPage[pages[i]]; }
      } else if (mode === 'ranges') {
        var grps = opts.rangeGroups;
        if (grps && grps.length) {
          for (i = 0; i < grps.length; i++) {
            var selg = [], seen = {};
            for (k = 0; k < grps[i].length; k++) {
              var pg = grps[i][k];
              if (byPage[pg] && !seen[pg]) { selg = selg.concat(byPage[pg]); seen[pg] = true; }
            }
            if (!selg.length) continue;
            ng(PT.pagesToRanges(grps[i]), Math.min.apply(null, grps[i]));
            groups[groups.length - 1].rows = selg;
          }
        } else {
          for (i = 0; i < (opts.ranges || []).length; i++) {
            var sel = [];
            for (k = opts.ranges[i][0]; k <= opts.ranges[i][1]; k++) if (byPage[k]) sel = sel.concat(byPage[k]);
            if (!sel.length) continue;
            ng('第' + opts.ranges[i][0] + '-' + opts.ranges[i][1] + '页', opts.ranges[i][0]);
            groups[groups.length - 1].rows = sel;
          }
        }
      } else if (mode === 'fixed') {
        var n = Math.max(1, parseInt(opts.n, 10) || 1);
        for (i = 0; i < pages.length; i += n) {
          var sel2 = [], endIdx = Math.min(pages.length - 1, i + n - 1);
          for (k = i; k <= endIdx; k++) sel2 = sel2.concat(byPage[pages[k]]);
          ng('第' + pages[i] + '-' + pages[endIdx] + '页', pages[i]);
          groups[groups.length - 1].rows = sel2;
        }
      } else if (mode === 'heading') {
        var lvl = Math.max(1, parseInt(opts.level, 10) || 1);
        ng('', 1);
        for (i = 0; i < rows.length; i++) {
          var hit = rows[i].heading && rows[i].heading <= lvl;
          if (hit && groups[groups.length - 1].rows.length) {
            ng(PT.shortTitle(rows[i].text, 30), rows[i].page);
            groups[groups.length - 1].title = rows[i].text;
          }
          groups[groups.length - 1].rows.push(rows[i]);
        }
      } else if (mode === 'section') {
        ng('', 1);
        for (i = 0; i < rows.length; i++) {
          groups[groups.length - 1].rows.push(rows[i]);
          if (rows[i].hasSect && i < rows.length - 1) ng('第' + (groups.length + 1) + '部分', rows[i + 1].page);
        }
      } else if (mode === 'manual_break') {
        // 只认作者手写的分页符 / 段前分页 / 分节符，与 Word 渲染标记无关
        var cur = 1;
        ng('第1部分', rows.length ? rows[0].page : 1);
        for (i = 0; i < rows.length; i++) {
          groups[groups.length - 1].rows.push(rows[i]);
          if (countHard(rows[i].node) > 0 && i < rows.length - 1) {
            cur++;
            ng('第' + cur + '部分', rows[i + 1].page);
          }
        }
      } else if (mode === 'every_block') {
        for (i = 0; i < rows.length; i++) { ng('', rows[i].page); groups[groups.length - 1].rows = [rows[i]]; }
      } else if (mode === 'every_n_blocks') {
        var nn = Math.max(1, parseInt(opts.n, 10) || 1);
        for (i = 0; i < rows.length; i += nn) {
          ng('第' + (Math.floor(i / nn) + 1) + '组', rows[i].page);
          groups[groups.length - 1].rows = rows.slice(i, i + nn);
        }
      } else if (mode === 'all') {
        ng('', 1); groups[0].rows = rows.slice();
      } else throw new Error('未知的 Word 拆分方式：' + mode);

      groups = groups.filter(function (g) { return g.rows.length; });
      for (i = 0; i < groups.length; i++) {
        var ps = groups[i].rows.map(function (r) { return r.page; });
        groups[i].start = Math.min.apply(null, ps);
        groups[i].end = Math.max.apply(null, ps);
        groups[i].pages = PT.rangeToArray(groups[i].start, groups[i].end);
      }
      return groups;
    },

    /* 一步式：字节 + 方式 + 参数 → 若干完整 docx（inspect/plan/build 必须共用同一份 DOM） */
    async split(buf, mode, opts, opt) {
      var info = await this.inspect(buf, opt);
      var groups = await this.plan(info, mode, opts);
      // plan 用的是这次 inspect 的 rows，build 需要同一份 rows：走同一次解析
      var sect = info.sectPr ? info.sectPr.cloneNode(true) : null;
      var body = info.body, doc = info.doc, Z2 = Z();
      var outs = [];
      for (var i = 0; i < groups.length; i++) {
        PT.checkCancel();
        var g = groups[i];
        while (body.firstChild) body.removeChild(body.firstChild);
        var appended = 0;
        for (var r = 0; r < g.rows.length; r++) {
          var cl = g.rows[r].node.cloneNode(true);
          // 页边界已经由“一份文件”体现，缓存标记和显式分页符都去掉，避免空白页
          var keepIt = stripPageBreaks(cl);
          if (!keepIt && g.rows.length > 1) continue;
          body.appendChild(cl);
          appended++;
        }
        if (!appended && g.rows.length) body.appendChild(g.rows[0].node.cloneNode(true));
        if (sect) body.appendChild(sect.cloneNode(true));
        var xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n' + new XMLSerializer().serializeToString(doc.documentElement);
        var z = await Z2.loadAsync(buf);
        z.file('word/document.xml', xml);
        try { await pruneDocumentMedia(z, xml); } catch (e) { /* 剪枝失败时保留完整媒体，不影响正文 */ }
        var data = await z.generateAsync({
          type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 },
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        });
        outs.push({
          data: data, pages: g.pages, start: g.start, end: g.end, label: g.label, title: g.title,
          preview: g.rows.slice(0, 2).map(function (x) { return x.text; }).join(' / ')
        });
        if ((opt || {}).onProgress) opt.onProgress(i + 1, groups.length);
      }
      return outs;
    },

    async findKeywordPages(info, words) {
      var hits = {};
      for (var i = 0; i < info.rows.length; i++) {
        var t = info.rows[i].fullText || '';
        for (var k = 0; k < words.length; k++) {
          if (words[k] && t.indexOf(words[k]) >= 0) { hits[info.rows[i].page] = true; break; }
        }
      }
      return Object.keys(hits).map(Number).sort(function (a, b) { return a - b; });
    }
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = PT.docx;
})(typeof window !== 'undefined' ? window : globalThis);
