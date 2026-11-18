/* PowerPoint(pptx) 引擎：按幻灯片拆分，并做 OPC 部件可达性闭包
   —— 未选中的幻灯片、其专属媒体、多余版式/母版都会被真正删掉，避免 PowerPoint 提示修复 */
(function (global) {
  'use strict';
  var PT = (global.PT = global.PT || {});
  var R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  var P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
  var XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n';
  var CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
  var MIME_PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

  function Z() { if (!global.JSZip) throw new Error('JSZip 未加载'); return global.JSZip; }
  function ln(n) { return n && n.localName ? n.localName : ''; }
  function parseXml(t) {
    var d = new DOMParser().parseFromString(t, 'application/xml');
    if (d.getElementsByTagName('parsererror').length) throw new Error('XML 解析失败');
    return d;
  }
  function relsPathOf(part) {            // part='' → 包级 _rels/.rels
    if (!part) return '_rels/.rels';
    var i = part.lastIndexOf('/');
    return (i < 0 ? '' : part.slice(0, i)) + '/_rels/' + part.slice(i + 1) + '.rels';
  }
  function ownerOfRels(relsPath) {        // relsPathOf 的逆运算
    if (relsPath === '_rels/.rels') return '';
    var m = /^(.*?)\/_rels\/(.+)\.rels$/.exec(relsPath);
    return m ? m[1] + '/' + m[2] : null;
  }
  function resolveTarget(basePart, target) {
    if (!target) return null;
    if (target.charAt(0) === '/') return target.slice(1);
    var segs = (basePart ? basePart : '').length ? basePart.slice(0, basePart.lastIndexOf('/') < 0 ? 0 : basePart.lastIndexOf('/')) : '';
    var joined = (segs ? segs + '/' : '') + target;
    var out = [], parts = joined.split('/');
    for (var i = 0; i < parts.length; i++) {
      if (parts[i] === '..') out.pop();
      else if (parts[i] !== '.' && parts[i] !== '') out.push(parts[i]);
    }
    return out.join('/');
  }
  function typeSuffix(t) { var i = (t || '').lastIndexOf('/'); return i < 0 ? (t || '') : t.slice(i + 1); }
  function isMasterPart(p) { return /\/(slideMasters|notesMasters|handoutMasters)\//.test(p); }

  async function relsOf(z, part) {
    var f = z.file(relsPathOf(part));
    if (!f) return [];
    var d = parseXml(await f.async('string'));
    var out = [];
    for (var i = 0; i < d.documentElement.childNodes.length; i++) {
      var n = d.documentElement.childNodes[i];
      if (n.nodeType !== 1 || ln(n) !== 'Relationship') continue;
      var mode = n.getAttribute('TargetMode') || 'Internal';
      var target = n.getAttribute('Target') || '';
      out.push({
        id: n.getAttribute('Id') || '', type: n.getAttribute('Type') || '', target: target,
        external: mode === 'External',
        resolved: mode === 'External' ? null : resolveTarget(part, target)
      });
    }
    return out;
  }
  async function writePart(z, path, doc) {
    z.file(path, XML_DECL + new XMLSerializer().serializeToString(doc.documentElement), { compression: 'DEFLATE' });
  }
  async function readPart(z, path) {
    var f = z.file(path);
    return f ? await f.async('string') : null;
  }
  function relTarget(ownerPart, targetPart) {
    var i = ownerPart.lastIndexOf('/');
    var oSegs = i < 0 ? [] : ownerPart.slice(0, i).split('/');
    var tSegs = targetPart.split('/');
    var common = 0;
    while (common < oSegs.length && common < tSegs.length - 1 && oSegs[common] === tSegs[common]) common++;
    var out = [];
    for (var u = common; u < oSegs.length; u++) out.push('..');
    return out.concat(tSegs.slice(common)).join('/');
  }
  function directChild(parent, name) {
    for (var n = parent.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 1 && ln(n) === name) return n;
    }
    return null;
  }
  function insertOrdered(parent, el, laterNames) {
    for (var n = parent.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 1 && laterNames.indexOf(ln(n)) >= 0) { parent.insertBefore(el, n); return; }
    }
    parent.appendChild(el);
  }
  async function writeRels(z, ownerPart, list) {
    var doc = parseXml(XML_DECL + '<Relationships xmlns="' + R + '"></Relationships>');
    var root = doc.documentElement;
    list.forEach(function (r) {
      var el = doc.createElementNS(R, 'Relationship');
      el.setAttribute('Id', r.id);
      el.setAttribute('Type', r.type);
      el.setAttribute('Target', r.target);
      if (r.external) el.setAttribute('TargetMode', 'External');
      root.appendChild(el);
    });
    await writePart(z, relsPathOf(ownerPart), doc);
  }
  var CT_GUESS = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff', svg: 'image/svg+xml',
    emf: 'image/x-emf', wmf: 'image/x-wmf', wdp: 'image/vnd.ms-photo',
    mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', mp4: 'video/mp4',
    avi: 'video/avi', mov: 'video/quicktime', wmv: 'video/x-ms-wmv',
    xml: 'application/xml', rels: 'application/vnd.openxmlformats-package.relationships+xml',
    bin: 'application/vnd.openxmlformats-officedocument.oleObject'
  };
  async function ctMapOf(z) {
    var out = { override: {}, def: {} };
    var text = await readPart(z, '[Content_Types].xml');
    if (!text) return out;
    var d = parseXml(text);
    [].slice.call(d.documentElement.childNodes).forEach(function (e) {
      if (e.nodeType !== 1) return;
      var t = e.getAttribute('ContentType') || '';
      if (ln(e) === 'Override') out.override[(e.getAttribute('PartName') || '').replace(/^\/+/, '')] = t;
      else if (ln(e) === 'Default') out.def[(e.getAttribute('Extension') || '').toLowerCase()] = t;
    });
    return out;
  }
  function ctFor(map, part) {
    if (map.override[part]) return map.override[part];
    var m = /\.([^.\/]+)$/.exec(part);
    if (!m) return '';
    var ext = m[1].toLowerCase();
    return map.def[ext] || CT_GUESS[ext] || 'application/octet-stream';
  }

  PT.pptx = {
    async inspect(buf) {
      var z = await Z().loadAsync(buf);
      var presText = await readPart(z, 'ppt/presentation.xml');
      if (!presText) throw new Error('不是有效的 .pptx（缺少 ppt/presentation.xml）');
      var pres = parseXml(presText);
      var relById = {};
      (await relsOf(z, 'ppt/presentation.xml')).forEach(function (r) { relById[r.id] = r; });
      var lst = pres.getElementsByTagNameNS(P, 'sldIdLst')[0];
      var slides = [];
      if (lst) {
        for (var i = 0; i < lst.childNodes.length; i++) {
          var n = lst.childNodes[i];
          if (n.nodeType !== 1 || ln(n) !== 'sldId') continue;
          var rel = relById[n.getAttributeNS(R, 'id')];
          if (rel && rel.resolved) slides.push({
            num: slides.length + 1, part: rel.resolved, rid: n.getAttributeNS(R, 'id'),
            sid: n.getAttribute('id') || ''
          });
        }
      }
      // PowerPoint 的「节」存在 p14:sectionLst 里，节里引用的是 sldId@id（不是 r:id）
      var sections = [];
      try {
        var P14 = 'http://schemas.microsoft.com/office/powerpoint/2010/main';
        var sl = pres.getElementsByTagNameNS(P14, 'sectionLst')[0];
        if (sl) {
          var numBySid = {};
          slides.forEach(function (s) { if (s.sid) numBySid[s.sid] = s.num; });
          var secEls = sl.getElementsByTagNameNS(P14, 'section');
          for (var si = 0; si < secEls.length; si++) {
            var sids = secEls[si].getElementsByTagNameNS(P14, 'sldId'), nums = [];
            for (var sk = 0; sk < sids.length; sk++) {
              var sid = sids[sk].getAttribute('id') || sids[sk].getAttributeNS(P14, 'id');
              var num = numBySid[sid];
              if (num != null && nums.indexOf(num) < 0) nums.push(num);
            }
            if (nums.length) {
              sections.push({
                name: (secEls[si].getAttribute('name') || ('第 ' + (sections.length + 1) + ' 节')).trim(),
                nums: nums.sort(function (a, b) { return a - b; })
              });
            }
          }
        }
      } catch (e) { sections = []; }
      for (var s = 0; s < slides.length; s++) {
        var sl = slides[s], txt = await readPart(z, sl.part);
        if (!txt) { sl.missing = true; sl.title = ''; sl.texts = []; continue; }
        var doc = parseXml(txt);
        var ts = doc.getElementsByTagName('a:t'), texts = [];
        for (var k = 0; k < ts.length; k++) { var v = (ts[k].textContent || '').trim(); if (v) texts.push(v); }
        sl.title = PT.shortTitle(texts[0] || '(无标题)', 40);
        sl.texts = texts;
        sl.hidden = doc.documentElement.getAttribute('show') === '0';
        var srels = await relsOf(z, sl.part);
        for (var q = 0; q < srels.length; q++) {
          if (typeSuffix(srels[q].type) !== 'notesSlide' || !srels[q].resolved) continue;
          var nt = await readPart(z, srels[q].resolved);
          if (!nt) continue;
          var nd = parseXml(nt), na = nd.getElementsByTagName('a:t'), arr = [];
          for (var m = 0; m < na.length; m++) { var w = (na[m].textContent || '').trim(); if (w) arr.push(w); }
          sl.notes = PT.shortTitle(arr.join(' '), 90);
        }
      }
      var media = [];
      Object.keys(z.files).forEach(function (p) { if (/^ppt\/media\//.test(p)) media.push(p); });
      return { z: z, slides: slides, count: slides.length, media: media, sections: sections };
    },

    /* 从 presentation.xml 出发，跟着关系走一遍，算出必须保留的部件 */
    async _closure(z, keepSlideParts) {
      var keepSet = {}; keepSlideParts.forEach(function (p) { keepSet[p] = true; });
      // 这些幻灯片用到哪些版式 / 版式又属于哪些母版
      var usedLayouts = {}, usedMasters = {};
      for (var i = 0; i < keepSlideParts.length; i++) {
        var srels = await relsOf(z, keepSlideParts[i]);
        for (var a = 0; a < srels.length; a++) {
          if (typeSuffix(srels[a].type) !== 'slideLayout' || !srels[a].resolved) continue;
          usedLayouts[srels[a].resolved] = true;
          var lrels = await relsOf(z, srels[a].resolved);
          for (var b = 0; b < lrels.length; b++) {
            if (typeSuffix(lrels[b].type) === 'slideMaster' && lrels[b].resolved) usedMasters[lrels[b].resolved] = true;
          }
        }
      }
      function wanted(fromPart, rel) {
        if (!rel.resolved) return false;
        var t = typeSuffix(rel.type);
        if (t === 'slide') return !!keepSet[rel.resolved];
        if (t === 'slideMaster' && fromPart === 'ppt/presentation.xml') return !!usedMasters[rel.resolved];
        if (t === 'slideLayout' && isMasterPart(fromPart) && fromPart.indexOf('/slideMasters/') >= 0) return !!usedLayouts[rel.resolved];
        return true;
      }
      var keep = {}, queue = [''], seen = {};
      while (queue.length) {
        var part = queue.shift();
        if (seen[part]) continue;
        seen[part] = true;
        if (part) keep[part] = true;
        var rl = await relsOf(z, part);
        for (var r = 0; r < rl.length; r++) {
          if (!wanted(part, rl[r])) continue;
          keep[relsPathOf(part)] = true;                       // 该部件的 rels 文件本身要留着
          if (part) keep[part] = true;
          if (!seen[rl[r].resolved]) queue.push(rl[r].resolved);
        }
      }
      keep['[Content_Types].xml'] = true;
      keep['ppt/presentation.xml'] = true;
      keep['_rels/.rels'] = true;
      keep['ppt/_rels/presentation.xml.rels'] = true;
      return keep;
    },

    /* 通用：某部件里 *IdLst 中指向已删部件的条目要一并删掉，否则关系 id 悬空 */
    async _pruneIdLists(z, partPath, removed) {
      if (!/\.xml$/.test(partPath)) return false;
      var text = await readPart(z, partPath);
      if (!text || text.indexOf('IdLst') < 0) return false;
      var d = parseXml(text);
      var byId = {}; (await relsOf(z, partPath)).forEach(function (r) { byId[r.id] = r; });
      var els = d.getElementsByTagName('*'), changed = false;
      for (var i = 0; i < els.length; i++) {
        if (!/IdLst$/.test(ln(els[i]))) continue;
        // 节的 p14:sldIdLst 用的是 p:sldId@id，不走关系，别按关系清理
        if (els[i].namespaceURI && els[i].namespaceURI !== P) continue;
        var kids = [].slice.call(els[i].childNodes);
        for (var k = 0; k < kids.length; k++) {
          var e = kids[k];
          if (e.nodeType !== 1) continue;
          var rel = byId[e.getAttributeNS(R, 'id')];
          // 关系被剪掉了，或目标部件已删，这条 sldId/其它 Id 都必须移除
          if (!rel || (rel.resolved && removed[rel.resolved])) { els[i].removeChild(e); changed = true; }
        }
      }
      if (changed) await writePart(z, partPath, d);
      return changed;
    },

    /* 按关系闭包裁剪：只保留 keepSlideParts 及它们用到的版式/母版/媒体，
       修 rels / IdLst / Content_Types / app.xml。z 会被原地修改。 */
    async _pruneToClosure(z, keepSlideParts, alreadyOrdered) {
      var keep = await this._closure(z, keepSlideParts);
      var all = Object.keys(z.files).filter(function (p) { return !z.files[p].dir; });
      var removed = {};
      all.forEach(function (p) { if (!keep[p]) removed[p] = true; });

      // 1) 先删部件，保证 removed 集合完整
      Object.keys(removed).forEach(function (p) { if (z.file(p)) z.remove(p); });

      // 2) 所有 .rels：去掉指向已删部件的关系
      var relsFiles = Object.keys(z.files).filter(function (p) { return /_rels\/.+\.rels$/.test(p) && !z.files[p].dir; });
      for (var i = 0; i < relsFiles.length; i++) {
        var rp = relsFiles[i], owner = ownerOfRels(rp);
        if (owner == null) continue;
        var text = await readPart(z, rp);
        if (!text) continue;
        var d = parseXml(text), kids = [].slice.call(d.documentElement.childNodes), dropped = 0;
        for (var k = 0; k < kids.length; k++) {
          var n = kids[k];
          if (n.nodeType !== 1 || ln(n) !== 'Relationship') continue;
          if ((n.getAttribute('TargetMode') || 'Internal') === 'External') continue;
          var resolved = resolveTarget(owner, n.getAttribute('Target') || '');
          if (resolved && removed[resolved]) { d.documentElement.removeChild(n); dropped++; }
        }
        if (dropped) await writePart(z, rp, d);
      }

      // 3) 各部件的 *IdLst 悬空条目（presentation / 各类 master）
      for (var a = 0; a < all.length; a++) {
        if (removed[all[a]]) continue;
        await this._pruneIdLists(z, all[a], removed);
      }

      // 4) presentation.xml：按选择顺序重排 sldIdLst，并裁掉指向已删页的节/自定义放映
      var pText = await readPart(z, 'ppt/presentation.xml');
      var pd = parseXml(pText), proot = pd.documentElement;
      var cs = pd.getElementsByTagNameNS(P, 'custShowLst')[0];
      if (cs && cs.parentNode) cs.parentNode.removeChild(cs);
      var lst = pd.getElementsByTagNameNS(P, 'sldIdLst')[0];
      var keptIds = {};
      if (lst) {
        var byId = {}; (await relsOf(z, 'ppt/presentation.xml')).forEach(function (r) { byId[r.id] = r; });
        var order = {}; keepSlideParts.forEach(function (p, idx) { if (order[p] == null) order[p] = idx; });
        var entries = [].slice.call(lst.childNodes).filter(function (e) { return e.nodeType === 1 && ln(e) === 'sldId'; });
        if (!alreadyOrdered) {
          entries.sort(function (x, y) {
            var px = (byId[x.getAttributeNS(R, 'id')] || {}).resolved;
            var py = (byId[y.getAttributeNS(R, 'id')] || {}).resolved;
            return (order[px] == null ? 1e9 : order[px]) - (order[py] == null ? 1e9 : order[py]);
          });
        }
        entries.forEach(function (e) { keptIds[e.getAttribute('id')] = true; lst.appendChild(e); });
      }
      // 节里的 p14:sldId 引用的是 p:sldId@id，必须跟着裁剪，否则节会指向不存在的页
      var P14 = 'http://schemas.microsoft.com/office/powerpoint/2010/main';
      var secLst = pd.getElementsByTagNameNS(P14, 'sectionLst')[0];
      if (secLst) {
        [].slice.call(secLst.getElementsByTagNameNS(P14, 'section')).forEach(function (sec) {
          [].slice.call(sec.getElementsByTagNameNS(P14, 'sldId')).forEach(function (e) {
            if (!keptIds[e.getAttribute('id')]) e.parentNode.removeChild(e);
          });
          if (!sec.getElementsByTagNameNS(P14, 'sldId').length) sec.parentNode.removeChild(sec);
        });
        if (!secLst.getElementsByTagNameNS(P14, 'section').length) {
          var ext = secLst.parentNode;
          if (ext && ln(ext) === 'ext' && ext.parentNode) ext.parentNode.removeChild(ext);
        }
      }
      await writePart(z, 'ppt/presentation.xml', pd);

      // 5) [Content_Types].xml：删掉已不存在部件的 Override
      var ctText = await readPart(z, '[Content_Types].xml');
      if (ctText) {
        var cd = parseXml(ctText);
        [].slice.call(cd.documentElement.childNodes).forEach(function (e) {
          if (e.nodeType !== 1 || ln(e) !== 'Override') return;
          var pn = (e.getAttribute('PartName') || '').replace(/^\//, '');
          if (removed[pn]) cd.documentElement.removeChild(e);
        });
        // 没有任何 .xml 之外部件时留着 Default 也无害，不处理
        await writePart(z, '[Content_Types].xml', cd);
      }

      // 6) docProps/app.xml：页数改掉、部件标题移除（避免与实际不一致）
      if (z.file('docProps/app.xml')) {
        var ad = parseXml(await readPart(z, 'docProps/app.xml'));
        var sEl = ad.getElementsByTagName('Slides')[0];
        if (sEl) sEl.textContent = String(keepSlideParts.length);
        ['TitlesOfParts', 'HeadingPairs'].forEach(function (name) {
          var e = ad.getElementsByTagName(name)[0];
          if (e && e.parentNode) e.parentNode.removeChild(e);
        });
        await writePart(z, 'docProps/app.xml', ad);
      }
      return removed;
    },

    async _buildOne(buf, keepSlideParts) {
      var z = await Z().loadAsync(buf);
      await this._pruneToClosure(z, keepSlideParts);
      return await this._pack(z);
    },

    async _pack(z) {
      // 媒体体积大时改 STORE（重复压缩照片/视频既慢又几乎没有收益）
      var mediaBytes = 0;
      Object.keys(z.files).forEach(function (p) {
        if (/^ppt\/media\//.test(p)) {
          var s = z.files[p].unsafeOriginalContent;
          if (s) mediaBytes += s.length;
        }
      });
      return await z.generateAsync({
        type: 'uint8array',
        compression: mediaBytes > 4 * 1024 * 1024 ? 'STORE' : 'DEFLATE',
        compressionOptions: { level: 6 },
        mimeType: MIME_PPTX
      });
    },

    /* 多文件混排：items = [{bytes, page(1基)}, ...]，第一份当底稿。
       外来页连同版式/母版/备注/媒体复制成新部件名，再按关系闭包整体裁剪。 */
    async arrangeMulti(items, opt) {
      opt = opt || {};
      if (!items || !items.length) throw new Error('没有幻灯片可以生成');
      var ZL = Z();
      var AFTER_MASTER = ['notesMasterIdLst', 'handoutMasterIdLst', 'sldIdLst', 'sldSz', 'notesSz',
        'smartTags', 'embeddedFontLst', 'custShowLst', 'photoAlbum', 'custDataLst', 'kinsoku',
        'defaultTextStyle', 'modifyVerifier', 'extLst'];
      var AFTER_NOTES = ['handoutMasterIdLst', 'sldIdLst', 'sldSz', 'notesSz', 'smartTags',
        'embeddedFontLst', 'custShowLst', 'photoAlbum', 'custDataLst', 'kinsoku',
        'defaultTextStyle', 'modifyVerifier', 'extLst'];
      var sources = [];
      var newCt = {}, copiedMasters = {}, copiedNotes = {};

      async function loadSource(bytes) {
        for (var i = 0; i < sources.length; i++) if (sources[i].bytes === bytes) return sources[i];
        var z = await ZL.loadAsync(bytes);
        var presText = await readPart(z, 'ppt/presentation.xml');
        if (!presText) throw new Error('不是有效的 .pptx（缺少 ppt/presentation.xml）');
        var pres = parseXml(presText);
        var relById = {};
        (await relsOf(z, 'ppt/presentation.xml')).forEach(function (r) { relById[r.id] = r; });
        var lst = pres.getElementsByTagNameNS(P, 'sldIdLst')[0], parts = [];
        if (lst) {
          [].slice.call(lst.childNodes).forEach(function (n) {
            if (n.nodeType !== 1 || ln(n) !== 'sldId') return;
            var rel = relById[n.getAttributeNS(R, 'id')];
            if (rel && rel.resolved) parts.push(rel.resolved);
          });
        }
        var s = { bytes: bytes, z: z, parts: parts, ct: await ctMapOf(z), map: {} };
        sources.push(s);
        return s;
      }

      var base = await loadSource(items[0].bytes);
      var z = base.z;
      var baseRels = await relsOf(z, 'ppt/presentation.xml');
      var baseHasNotes = baseRels.some(function (r) { return typeSuffix(r.type) === 'notesMaster'; });

      var seq = {};
      function allocPart(p) {
        var m = /^(.*\/)?([^\/]*?)(\d*)(\.[^.]+)?$/.exec(p);
        var dir = (m && m[1]) || '', stem = (m && m[2]) || 'part', ext = (m && m[4]) || '';
        var key = dir + '|' + stem + '|' + ext;
        if (!seq[key]) seq[key] = 1;
        var n = seq[key], dest;
        do { dest = dir + stem + n + ext; n++; } while (z.file(dest));
        seq[key] = n;
        return dest;
      }

      async function copyPart(src, srcPart) {
        if (src.map[srcPart]) return src.map[srcPart];
        var f = src.z.file(srcPart);
        if (!f) return null;
        var dest = allocPart(srcPart);
        src.map[srcPart] = dest;
        z.file(dest, await f.async('uint8array'));
        var ct = ctFor(src.ct, srcPart);
        if (ct) newCt[dest] = ct;
        if (/^ppt\/slideMasters\/[^\/]+\.xml$/.test(dest)) copiedMasters[dest] = true;
        if (/^ppt\/notesMasters\/[^\/]+\.xml$/.test(dest)) copiedNotes[dest] = true;
        var rels = await relsOf(src.z, srcPart), out = [], seen = {};
        for (var i = 0; i < rels.length; i++) {
          var r = rels[i];
          if (!r.id || seen[r.id]) continue;
          seen[r.id] = true;
          if (r.external) { out.push({ id: r.id, type: r.type, target: r.target, external: true }); continue; }
          var t = typeSuffix(r.type);
          // 一个包里只允许一个备注母版；底稿有时，外来备注只能丢掉
          if (t === 'notesSlide' && baseHasNotes) continue;
          if (t === 'handoutMaster') continue;
          if (!r.resolved || !src.z.file(r.resolved)) continue;
          var destTarget = await copyPart(src, r.resolved);
          if (!destTarget) continue;
          out.push({ id: r.id, type: r.type, target: relTarget(dest, destTarget), external: false });
        }
        if (out.length) await writeRels(z, dest, out);
        return dest;
      }

      var ordered = [];
      for (var i = 0; i < items.length; i++) {
        PT.checkCancel();
        var src = await loadSource(items[i].bytes);
        var part = src.parts[(items[i].page | 0) - 1];
        if (!part) throw new Error('第 ' + items[i].page + ' 页不存在');
        var target = src === base ? part : await copyPart(src, part);
        if (target) ordered.push(target);
        if (opt.onProgress) opt.onProgress(i + 1, items.length);
      }
      if (!ordered.length) throw new Error('没有可用的幻灯片');

      var pd = parseXml(await readPart(z, 'ppt/presentation.xml'));
      var proot = pd.documentElement;
      var rd = parseXml(await readPart(z, 'ppt/_rels/presentation.xml.rels'));
      var rroot = rd.documentElement;
      var maxR = 0;
      [].slice.call(rroot.childNodes).forEach(function (n) {
        if (n.nodeType !== 1) return;
        var m = /^rId(\d+)$/.exec(n.getAttribute('Id') || '');
        if (m) maxR = Math.max(maxR, +m[1]);
      });
      var sldLst = directChild(proot, 'sldIdLst');
      var maxSid = 255;
      [].slice.call(pd.getElementsByTagNameNS(P, 'sldId')).forEach(function (e) {
        var v = parseInt(e.getAttribute('id'), 10);
        if (!isNaN(v)) maxSid = Math.max(maxSid, v);
      });
      if (!sldLst) {
        sldLst = pd.createElementNS(P, 'p:sldIdLst');
        insertOrdered(proot, sldLst, AFTER_NOTES);
      }
      [].slice.call(sldLst.childNodes).forEach(function (n) {
        if (n.nodeType === 1) sldLst.removeChild(n);
      });
      function addPresRel(type, target) {
        var id = 'rId' + (++maxR);
        var el = rd.createElementNS(R, 'Relationship');
        el.setAttribute('Id', id);
        el.setAttribute('Type', type);
        el.setAttribute('Target', relTarget('ppt/presentation.xml', target));
        rroot.appendChild(el);
        return id;
      }
      ordered.forEach(function (part) {
        var rid = addPresRel(R + '/slide', part);
        var se = pd.createElementNS(P, 'p:sldId');
        se.setAttribute('id', String(++maxSid));
        se.setAttributeNS(R, 'r:id', rid);
        sldLst.appendChild(se);
      });

      // 外来母版必须在 presentation 里登记，否则 PowerPoint 会认为部件游离
      var masterParts = Object.keys(copiedMasters);
      if (masterParts.length) {
        var ml = directChild(proot, 'sldMasterIdLst');
        if (!ml) { ml = pd.createElementNS(P, 'p:sldMasterIdLst'); insertOrdered(proot, ml, AFTER_MASTER); }
        var maxMid = 2147483647;
        [].slice.call(pd.getElementsByTagNameNS(P, 'sldMasterId')).forEach(function (e) {
          var v = parseInt(e.getAttribute('id'), 10);
          if (!isNaN(v)) maxMid = Math.max(maxMid, v);
        });
        masterParts.forEach(function (part) {
          var rid = addPresRel(R + '/slideMaster', part);
          var el = pd.createElementNS(P, 'p:sldMasterId');
          el.setAttribute('id', String(++maxMid));
          el.setAttributeNS(R, 'r:id', rid);
          ml.appendChild(el);
        });
      }
      var noteParts = Object.keys(copiedNotes);
      if (noteParts.length && !baseHasNotes) {
        var nl = directChild(proot, 'notesMasterIdLst');
        if (!nl) { nl = pd.createElementNS(P, 'p:notesMasterIdLst'); insertOrdered(proot, nl, AFTER_NOTES); }
        var rid2 = addPresRel(R + '/notesMaster', noteParts[0]);
        var ne = pd.createElementNS(P, 'p:notesMasterId');
        ne.setAttributeNS(R, 'r:id', rid2);
        nl.appendChild(ne);
      }
      await writePart(z, 'ppt/presentation.xml', pd);
      await writePart(z, 'ppt/_rels/presentation.xml.rels', rd);

      // 复制来的部件要补 Content_Types，否则 PowerPoint 直接报修复
      var ctText = await readPart(z, '[Content_Types].xml');
      if (ctText) {
        var cd = parseXml(ctText), haveCt = {};
        [].slice.call(cd.documentElement.childNodes).forEach(function (e) {
          if (e.nodeType === 1 && ln(e) === 'Override') haveCt[(e.getAttribute('PartName') || '').replace(/^\/+/, '')] = true;
        });
        var ctChanged = false;
        Object.keys(newCt).forEach(function (p) {
          if (haveCt[p] || !newCt[p]) return;
          var el = cd.createElementNS(CT, 'Override');
          el.setAttribute('PartName', '/' + p);
          el.setAttribute('ContentType', newCt[p]);
          cd.documentElement.appendChild(el);
          ctChanged = true;
        });
        if (ctChanged) await writePart(z, '[Content_Types].xml', cd);
      }

      await this._pruneToClosure(z, ordered, true);
      return await this._pack(z);
    },

    /* chunks = [{pages:[1基幻灯片序号], label, title}] */
    async split(buf, chunks, opt) {
      opt = opt || {};
      var info = await this.inspect(buf);
      var byNum = {}; info.slides.forEach(function (s) { byNum[s.num] = s.part; });
      var outs = [];
      for (var i = 0; i < chunks.length; i++) {
        PT.checkCancel();
        var pages = chunks[i].pages;
        var parts = pages.map(function (p) { return byNum[p]; }).filter(Boolean);
        if (!parts.length) continue;
        var data = await this._buildOne(buf, parts);
        outs.push({
          data: data, pages: pages, start: pages[0], end: pages[pages.length - 1],
          label: chunks[i].label, title: chunks[i].title,
          preview: pages.map(function (p) { return (info.slides[p - 1] || {}).title || ''; }).filter(Boolean).join(' | ')
        });
        if (opt.onProgress) opt.onProgress(i + 1, chunks.length);
        await new Promise(function (r) { setTimeout(r, 0); });
      }
      return outs;
    }
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = PT.pptx;
})(typeof window !== 'undefined' ? window : globalThis);
