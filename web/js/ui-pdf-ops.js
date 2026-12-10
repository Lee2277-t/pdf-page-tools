/* PDF 一次性操作面板：盖水印 / 加页码 / 转方向 / 拼图（几合 1）。
   这四块只有点开对应面板才用得到，首屏只留入口；点开时由
   PT.ensureGroup('ui-pdfops') 取这一份。四者互斥（开一个就收起别的），
   所以放同一个文件里共用 U.mark / U.pn / U.rot / U.nup / U.wmImage 这些面板状态。
   单文件构建把这一份内联进 data-pt-src 占位，file:// 双击仍然零外部请求。 */
(function (global) {
  'use strict';
  var PT = global.PT;
  var A = PT.app;
  var $ = A.$, $$ = A.$$;
  var U = A.uiState;
  var cur = A.cur, toast = A.toast, failToast = A.failToast, logNote = A.logNote;
  var pageList = A.pageList, checkSource = A.checkSource;

  /* ---------------- 盖水印：往页面上贴一张透明的水印图，正文一个字节不动 ---------------- */
  U.mark = null;
  U.wmImage = null;                 // {name, bytes, url}：面板里选中的那张水印图片
  var WM_POS_CN = { c: '居中', tl: '左上', tr: '右上', bl: '左下', br: '右下' };

  /* 铺满时「放在哪」这一项没有意义（引擎里 pos 只对 single 生效），留着会让人以为它管用 */
  function syncWmPos() {
    var picked = document.querySelector('input[name=wmstyle]:checked');
    $('#wmPos').hidden = !picked || picked.value !== 'single';
  }

  /* 文字 / 图片两套各有自己的项：字号与颜色只对字有意义，图宽只对图有意义，
     留着不该管的输入框，用户填了不给结果只会以为功能坏了 */
  function syncWmKind() {
    var picked = document.querySelector('input[name=wmkind]:checked');
    var isImg = !!picked && picked.value === 'image';
    $('#wmRowText').hidden = isImg;
    $('#wmRowVary').hidden = isImg;
    $('#wmSize').hidden = isImg;
    $('#labWmSize').hidden = isImg;
    $('#wmWidth').hidden = !isImg;
    $('#labWmWidth').hidden = !isImg;
    $('#wmColor').hidden = isImg;
    $('#btnWmPick').hidden = !isImg;
    $('#wmImgName').textContent = U.wmImage
      ? (U.wmImage.name + ' · ' + PT.fmtSize(U.wmImage.bytes.length))
      : (isImg ? '还没选，点左边「选图片…」' : '没选图片');
    $('#wmThumb').hidden = !(isImg && U.wmImage);
  }

  async function wmPickFile(f) {
    if (!f) return;
    if (!/^image\//.test(f.type || '')) return toast('水印图片要选 PNG / JPG 这类图片文件', true);
    if (f.size > 20 * 1024 * 1024) return toast('水印图片超过 20 MB 了，换一张小一点的', true);
    var u8;
    try { u8 = new Uint8Array(await f.arrayBuffer()); } catch (e) {
      return toast('这张图片读不出来：' + ((e && e.message) || String(e)), true);
    }
    if (U.wmImage && U.wmImage.url) URL.revokeObjectURL(U.wmImage.url);
    U.wmImage = { name: f.name, bytes: u8, url: URL.createObjectURL(f) };
    $('#wmThumb').removeAttribute('src');
    $('#wmThumb').src = U.wmImage.url;
    syncWmKind();
    toast('水印图片：' + f.name + '（' + PT.fmtSize(u8.length) + '）');
  }

  function openMarkBox() {
    var c = cur();
    if (!c) return;
    if (c.kind !== 'pdf') return toast('盖水印只支持 PDF', true);
    var box = $('#markBox');
    box.hidden = false;
    box.scrollIntoView({ block: 'nearest' });
    $('#markSum').textContent = '填上水印上的字，点「生成带水印的副本」';
    $('#markList').innerHTML = '';
    $('#wmText').value = '';
    $('#wmPages').value = '';
    $('#wmWidth').value = '';
    $('#wmImage').value = '';
    if (U.wmImage && U.wmImage.url) URL.revokeObjectURL(U.wmImage.url);
    U.wmImage = null;
    $('#wmThumb').hidden = true;
    $('#wmThumb').removeAttribute('src');
    var back2text = document.querySelector('input[name=wmkind][value=text]');
    if (back2text) back2text.checked = true;   // 图随面板一起清掉了，类型也得跟着回到「文字」
    var back2fore = document.querySelector('input[name=wmlayer][value=fore]');
    if (back2fore) back2fore.checked = true;   // 层也回默认：上一次选了「垫在下面」不该带到下一份
    U.mark = null;
    syncWmKind();
    syncWmPos();
  }

  /* 这几项留空＝用引擎的默认值。填了就得在范围内：字号填成 400 会变成「每页都放不下」，
     看着像功能没生效，其实是填错了，当场拦下比事后猜划算。 */
  function wmNum(sel, label, lo, hi) {
    var raw = String($(sel).value || '').trim();
    if (!raw) return null;
    var n = Number(raw);
    if (isNaN(n) || n < lo || n > hi) throw new Error('「' + label + '」只能填 ' + lo + ' 到 ' + hi + ' 之间的数（留空就用默认）');
    return n;
  }

  function wmOpts(total) {
    var picked = document.querySelector('input[name=wmstyle]:checked');
    var kindP = document.querySelector('input[name=wmkind]:checked');
    var layerP = document.querySelector('input[name=wmlayer]:checked');
    var o = {
      kind: kindP ? kindP.value : 'text',
      text: $('#wmText').value || '',
      style: picked ? picked.value : 'tile',
      pos: $('#wmPos').value,
      layer: layerP ? layerP.value : 'fore',
      color: String($('#wmColor').value || '120,120,120').split(',').map(Number)
    };
    if (o.kind === 'image') {
      if (!U.wmImage) throw new Error('选了「图片」水印，得先点「选图片…」挑一张');
      o.image = U.wmImage.bytes;
      o.imageName = U.wmImage.name;
      o.text = '';                    // 图片模式不带字，别让报数里混进一句没画上去的话
      var wd = wmNum('#wmWidth', '图宽', 4, 1200);
      if (wd !== null) o.width = wd;
    } else {
      var size = wmNum('#wmSize', '字号', 4, 600);
      if (size !== null) o.size = size;
    }
    var angle = wmNum('#wmAngle', '斜度', -360, 360);
    if (angle !== null) o.angle = angle;
    var op = wmNum('#wmOpacity', '不透明度', 0.02, 1);
    if (op !== null) o.opacity = op;
    var gap = wmNum('#wmGap', '铺满时间距', 0, 600);
    if (gap !== null) o.gap = gap;
    var mg = wmNum('#wmMargin', '离边', 0, 300);
    if (mg !== null) o.margin = mg;
    var txt = String($('#wmPages').value || '').trim();
    o.pages = txt ? PT.parsePageSpec(txt, total) : 'all';
    return o;
  }

  function markFail(e) {
    var msg = (e && e.message) || String(e);
    $('#markSum').textContent = '';
    $('#markList').innerHTML = '<li><span class="warn">没能盖上水印：</span>' + PT.escapeHtml(msg) + '</li>';
    if (msg.indexOf('口令') >= 0) {
      $('#markList').innerHTML += '<li><span class="muted">带口令的件先回到拆分页解锁，再来盖水印。</span></li>';
    }
    var c = cur();
    if (c) logNote(c.name, '盖水印', '没动手（已拦下）', msg, 'warn');
  }

  /* 面板逐页一行：盖了几块、哪页没盖、为什么没盖，引擎报什么就写什么 */
  function markRows(res) {
    var m = res.mark, r1 = function (n) { return Math.round(n * 10) / 10; };
    var isImg = m.kind === 'image';
    var rows = [];
    rows.push([isImg ? '水印图' : '水印', 'muted', '「' + m.label + '」· ' +
      (m.style === 'single' ? '只盖一块（' + (WM_POS_CN[m.pos] || m.pos) + '）' : '整页斜着铺满') +
      (m.layer === 'back' ? ' · 垫在正文下面' : ' · 压在正文上面') +
      (isImg ? ' · 宽 ' + r1(m.widthPt) + ' 磅 · 原图 ' + m.srcW + '×' + m.srcH + ' 像素'
             : ' · 字号 ' + r1(m.size) + ' 磅 · 颜色 rgb(' + m.color.join(',') + ')') +
      ' · 斜 ' + r1(m.angle) + ' 度 · 不透明度 ' + r1(m.opacity)]);
    if (m.stripW) {
      rows.push([isImg ? '一张水印占' : '一条水印占', 'muted', r1(m.stripW) + ' × ' + r1(m.stripH) + ' 磅' +
        (isImg ? '（按页面上显示出来的方向量，已含斜出去的外框）· 烘成 ' + m.pxW + '×' + m.pxH + ' 像素、' + m.pngKb + ' KB'
               : '（按页面上显示出来的方向量，含字外面的留白）') +
        ' · 整份新嵌 ' + m.imageObjects + ' 张图（' +
        (m.vary && m.vary.on ? '每页一张，共 ' + m.vary.unique + ' 种写法' : '每种页面转向各一张') + '）']);
    }
    /* 逐页变化要把「第 1 页印的是什么、最后一页印的是什么」摊开说，不然用户没法确认页码真的跟着走了 */
    if (m.vary && m.vary.on) {
      var tx = m.perPage.filter(function (x) { return x.text; });
      var head = tx.length ? tx[0].text : '';
      var tail = tx.length ? tx[tx.length - 1].text : '';
      rows.push(['按页变化', 'ok', '模板「' + m.vary.template + '」· 共 ' + m.vary.unique + ' 种写法' +
        (tx.length ? ' · 第 ' + tx[0].page + ' 页印「' + head + '」、第 ' + tx[tx.length - 1].page + ' 页印「' + tail + '」' : '') +
        ' · 每页各烘一张图，页数多时文件会比整份一张大']);
    }
    m.perPage.forEach(function (x) {
      rows.push(['第 ' + x.page + ' 页' + (x.tiles ? '' : '没盖'), x.tiles ? 'ok' : 'warn',
        x.tiles ? (x.tiles + ' 块') : (x.why || '这一页没盖')]);
    });
    m.skipped.forEach(function (x) {
      rows.push(['第 ' + x.page + ' 页', 'muted', x.why || '这页没勾，没盖']);
    });
    if (m.check) {
      rows.push(['产物自查', m.check.missed ? 'warn' : 'ok', m.check.missed
        ? (m.check.missed + ' 页盖完翻回去没找到水印那张图，请核对')
        : ('产物重读过 ' + m.check.pages + ' 页，盖过的页都找到了水印那张图')]);
    }
    rows.push(['正文', 'muted', '一个字没改（水印是另贴上去的一张透明图' +
      (m.layer === 'back' ? '，而且垫在正文下面，连字都没挡' : '') + '）· 原有图片也没动 · 仍是 ' + res.pages + ' 页']);
    return rows;
  }

  function paintMark(res, base) {
    var m = res.mark;
    var dirty = (m.layer === 'back' ? ' · 垫在正文下面（不挡字）' : '') +
      (m.tooBig ? ' · ' + m.tooBig + ' 页放不下没盖' : '') +
      (m.vary && m.vary.on ? ' · 按页变化 ' + m.vary.unique + ' 种写法' : '') +
      (m.skipped.length ? ' · ' + m.skipped.length + ' 页没勾着，没动' : '') +
      (m.check && m.check.missed ? ' · 自查有 ' + m.check.missed + ' 页没查到，见下面' : '');
    $('#markSum').innerHTML = '<span class="' + (m.placed ? 'ok' : 'warn') + '">' + (m.placed ? '盖好了' : '一块也没盖上') +
      '</span><span class="muted"> · 贴了 ' + m.placed + ' 块 · 铺满 ' + m.marked + ' 页' + dirty + '</span>';
    var rows = markRows(res);
    rows.push(['产物', 'muted', base + '（' + PT.fmtSize(res.inputBytes) + ' → ' + PT.fmtSize(res.outputBytes) + '）']);
    $('#markList').innerHTML = rows.map(function (r) {
      return '<li><span class="' + r[1] + '">' + r[0] + '：</span>' + PT.escapeHtml(r[2]) + '</li>';
    }).join('');
  }

  function logMarkTrail(c, res, base) {
    var m = res.mark;
    m.perPage.forEach(function (x) {
      if (!x.tiles) logNote(c.name, '盖水印', '第 ' + x.page + ' 页没盖', x.why || '放不下这么大的水印', 'warn');
    });
    m.skipped.forEach(function (x) {
      logNote(c.name, '盖水印', '第 ' + x.page + ' 页没动', x.why || '这页没勾，没盖', 'muted');
    });
    if (m.check && m.check.missed) {
      logNote(c.name, '盖水印', '自查有出入', m.check.missed + ' 页盖完翻回去没找到水印那张图', 'warn');
    }
    logNote(c.name, '盖水印', m.placed ? '贴了 ' + m.placed + ' 块（铺满 ' + m.marked + ' 页）' : '一块也没贴',
      '「' + m.label + '」· ' + (m.style === 'single' ? '只盖一块（' + (WM_POS_CN[m.pos] || m.pos) + '）' : '整页铺满') +
      (m.layer === 'back' ? '（垫在正文下面）' : '') +
      ' · ' + (m.kind === 'image'
        ? '图宽 ' + Math.round(m.widthPt) + ' 磅（原图 ' + m.srcW + '×' + m.srcH + ' 像素）'
        : '字号 ' + Math.round(m.size) + ' 磅') +
      ' · 斜 ' + Math.round(m.angle) + ' 度 · 不透明度 ' + m.opacity +
      ' · ' + (m.kind === 'image' ? '一张占 ' : '一条占 ') + Math.round(m.stripW) + '×' + Math.round(m.stripH) + ' 磅 · 新嵌 ' + m.imageObjects + ' 张图' +
      (m.vary && m.vary.on ? '（按页变化，' + m.vary.unique + ' 种写法）' : '') +
      (m.tooBig ? ' · ' + m.tooBig + ' 页放不下没盖' : '') +
      (m.skipped.length ? ' · ' + m.skipped.length + ' 页没勾' : '') +
      ' · ' + PT.fmtSize(res.inputBytes) + ' → ' + PT.fmtSize(res.outputBytes) + ' · 仍是 ' + res.pages + ' 页 · 正文没改（' + base + '）',
      m.placed ? 'ok' : 'warn');
  }

  async function runWatermark() {
    var c = cur();
    if (!c) return;
    if (c.kind !== 'pdf') return toast('盖水印只支持 PDF', true);
    var total = c.info && c.info.count ? c.info.count : 0;
    var opts;
    try { opts = wmOpts(total); } catch (e) { return markFail(e); }
    $('#markSum').textContent = '正在盖水印…';
    $('#markList').innerHTML = '';
    var src;
    try { src = await checkSource(c); } catch (e) { return markFail(e); }
    var res;
    try {
      res = await PT.pdf.watermark(src, opts);
    } catch (e) {
      return markFail(e);
    }
    var base = PT.stripExt(c.name) + '_已盖水印.pdf';
    try {
      var out = await PT.emitOutputs([{ name: base, data: res.bytes }], PT.stripExt(c.name) + '_已盖水印');
      U.mark = { entry: c, res: res, at: new Date().toLocaleString() };
      paintMark(res, base);
      logMarkTrail(c, res, base);
      if (!res.mark.placed) toast('一页都没盖上（每页都放不下这么大的水印），把字号改小一点再来', true);
      else if (res.mark.tooBig) toast('盖好了，但有 ' + res.mark.tooBig + ' 页放不下这么大的水印、保持原样', true);
      else toast(out.kind === 'dir' ? '带水印的 PDF 已存到输出文件夹' : '带水印的 PDF 已开始下载');
    } catch (e) {
      failToast(e, '产物保存失败');
      logNote(c.name, '盖水印', '盖好了但没存下', (e && e.message) || String(e), 'warn');
    }
  }

  /* ---------------- 加页码：真文字（可选中、可搜索），原内容流一个字节不动 ---------------- */
  U.pn = null;
  var PN_POS_CN = { bc: '底部居中', bl: '左下角', br: '右下角', tc: '顶部居中', tl: '左上角', tr: '右上角' };

  function pnNum(sel, label, lo, hi) {
    var v = String($(sel).value || '').trim();
    if (!v) return null;
    var n = Number(v);
    if (!isFinite(n) || n < lo || n > hi) throw new Error('「' + label + '」只能填 ' + lo + ' 到 ' + hi + ' 之间的数（留空就用默认）');
    return n;
  }

  function pnOpts(total) {
    var o = {};
    var fmt = String($('#pnFormat').value || '').trim();
    if (fmt) {
      if (!/\{n\}|\{total\}/.test(fmt)) throw new Error('页码格式里要有 {n}（这一页的页码）或 {total}（总页数）');
      if (!/^[\x20-\x7e]*$/.test(fmt)) throw new Error('页码格式只收英文和数字（用的是内置 Helvetica 字体），中文请改用「盖水印」');
      o.format = fmt;
    }
    o.position = $('#pnPos').value || 'bc';
    var size = pnNum('#pnSize', '字号', 6, 36); if (size !== null) o.size = size;
    var mg = pnNum('#pnMargin', '离边', 0, 300); if (mg !== null) o.margin = mg;
    var st = pnNum('#pnStart', '起始页码', 0, 999999); if (st !== null) o.start = Math.round(st);
    o.color = String($('#pnColor').value || '0.35,0.35,0.35').split(',').map(Number);
    o.labels = $('#pnLabels').checked;
    var txt = String($('#pnPages').value || '').trim();
    if (!txt) { o.pages = 'all'; return o; }
    o.pages = pageList(txt, total);
    return o;
  }

  function pnFail(e) {
    var msg = (e && e.message) || String(e);
    var c = cur();
    $('#pnSum').textContent = '';
    $('#pnList').innerHTML = '<li><span class="warn">没能加上页码：</span>' + PT.escapeHtml(msg) + '</li>';
    if (c) logNote(c.name, '加页码', '没动手（已拦下）', msg, 'warn');
    toast(msg, true);
  }

  function openPnBox() {
    var c = cur();
    if (!c) return;
    if (c.kind !== 'pdf') return toast('加页码只支持 PDF', true);
    var box = $('#pnBox');
    box.hidden = false;
    box.scrollIntoView({ block: 'nearest' });
    U.rot = null; $('#rotBox').hidden = true;
    $('#pnSum').textContent = '填好页码格式和位置，点「生成加好页码的副本」';
    $('#pnList').innerHTML = '';
    $('#pnFormat').value = '';
    $('#pnPos').value = 'bc';
    $('#pnSize').value = '';
    $('#pnMargin').value = '';
    $('#pnStart').value = '';
    $('#pnColor').value = '0.35,0.35,0.35';
    $('#pnPages').value = '';
    $('#pnLabels').checked = true;
    U.pn = null;
  }

  function pnRows(res) {
    var rows = [];
    rows.push(['页码格式', 'muted', res.format + ' · ' + (PN_POS_CN[res.position] || res.position) +
      ' · 字号 ' + res.size + ' 磅 · 离边 ' + res.margin + ' 磅 · 起始 ' + res.start]);
    if (res.ignored && res.ignored.length) {
      rows.push(['页码写超了范围', 'warn', res.ignored.join('、') + ' 在这份里不存在，已忽略']);
    }
    res.skipped.forEach(function (x) { rows.push(['第 ' + x.page + ' 页没加', 'warn', x.why]); });
    if (res.check) {
      rows.push(['自查', res.check.bad ? 'warn' : 'ok', res.check.bad
        ? res.check.badPages.join('、') + ' 页翻回去没查到页码'
        : '逐页重读产物，' + res.check.pages + ' 页的页码内容与写进去的一致']);
    }
    if (res.labels) {
      rows.push(['页码标签', res.labels.written ? 'ok' : 'muted', res.labels.written
        ? '写了 ' + res.labels.count + ' 页（' + res.labels.first + '～' + res.labels.last + '），阅读器页码栏跟纸面对上了'
        : (res.labels.why || '没写')]);
      if (res.check && res.check.labels) {
        rows.push(['标签自查', res.check.labels.ok ? 'ok' : 'warn', res.check.labels.ok
          ? '翻回去读标签：首 ' + res.check.labels.first + ' / 末 ' + res.check.labels.last
          : '标签回读对不上（首 ' + res.check.labels.first + ' / 末 ' + res.check.labels.last + '）']);
      }
    }
    rows.push(['字体', 'muted', '内置 Helvetica，不用嵌字体（所以格式只收英文数字）']);
    return rows;
  }

  function paintPn(res, base) {
    var dirty = (res.skipped.length ? ' · ' + res.skipped.length + ' 页放不下没加' : '') +
      (res.check && res.check.bad ? ' · 自查有 ' + res.check.bad + ' 页没查到' : '') +
      (res.labels && res.labels.written ? ' · 页码标签也写了' : '');
    $('#pnSum').innerHTML = '<span class="' + (res.drawn ? 'ok' : 'warn') + '">' + (res.drawn ? '加好了' : '一页也没加上') +
      '</span><span class="muted"> · ' + res.drawn + ' 页' + (res.drawn ? ' · 编号 ' + res.start + ' 到 ' + res.last : '') + dirty + '</span>';
    var rows = pnRows(res);
    rows.push(['产物', 'muted', base + '（' + PT.fmtSize(res.inputBytes) + ' → ' + PT.fmtSize(res.outputBytes) + '）']);
    $('#pnList').innerHTML = rows.map(function (r) {
      return '<li><span class="' + r[1] + '">' + r[0] + '：</span>' + PT.escapeHtml(r[2]) + '</li>';
    }).join('');
  }

  function logPnTrail(c, res, base) {
    res.skipped.forEach(function (x) {
      logNote(c.name, '加页码', '第 ' + x.page + ' 页没加', x.why || '页面放不下', 'warn');
    });
    if (res.ignored && res.ignored.length) {
      logNote(c.name, '加页码', '页码写超了范围', res.ignored.join('、') + ' 在这份里不存在，已忽略', 'warn');
    }
    if (res.check && res.check.bad) {
      logNote(c.name, '加页码', '自查有出入', res.check.bad + ' 页翻回去没查到页码（第 ' + res.check.badPages.join('、') + ' 页）', 'warn');
    }
    if (res.labels) {
      if (res.labels.written) {
        logNote(c.name, '加页码', '页码标签也写了',
          res.labels.count + ' 页（' + res.labels.first + '～' + res.labels.last + '），阅读器页码栏跟纸面走', 'ok');
      } else if (res.labels.why) {
        logNote(c.name, '加页码', '页码标签没写', res.labels.why);
      }
    }
    logNote(c.name, '加页码', res.drawn ? '加了 ' + res.drawn + ' 个页码' : '一页也没加',
      '「' + res.format + '」· ' + (PN_POS_CN[res.position] || res.position) + ' · 字号 ' + res.size + ' 磅 · 离边 ' + res.margin + ' 磅' +
      (res.drawn ? ' · 编号 ' + res.start + ' 到 ' + res.last : '') +
      (res.skipped.length ? ' · ' + res.skipped.length + ' 页没加' : '') +
      ' · ' + PT.fmtSize(res.inputBytes) + ' → ' + PT.fmtSize(res.outputBytes) + ' · 仍是 ' + res.total + ' 页 · 正文没改（' + base + '）',
      res.drawn ? 'ok' : 'warn');
  }

  async function runPagenum() {
    var c = cur();
    if (!c) return;
    if (c.kind !== 'pdf') return toast('加页码只支持 PDF', true);
    var total = c.info && c.info.count ? c.info.count : 0;
    var opts;
    try { opts = pnOpts(total); } catch (e) { return pnFail(e); }
    $('#pnSum').textContent = '正在加页码…';
    $('#pnList').innerHTML = '';
    var src;
    try { src = await checkSource(c); } catch (e) { return pnFail(e); }
    var res;
    try {
      res = await PT.pdf.pageNumbers(src, opts);
    } catch (e) {
      return pnFail(e);
    }
    var base = PT.stripExt(c.name) + '_已加页码.pdf';
    try {
      var out = await PT.emitOutputs([{ name: base, data: res.bytes }], PT.stripExt(c.name) + '_已加页码');
      U.pn = { entry: c, res: res, at: new Date().toLocaleString() };
      paintPn(res, base);
      logPnTrail(c, res, base);
      if (!res.drawn) toast('一页也没加上，页面太小，把字号或离边改小一点再来', true);
      else if (res.skipped.length) toast('加好了，但有 ' + res.skipped.length + ' 页放不下、保持原样', true);
      else toast(out.kind === 'dir' ? '加了页码的 PDF 已存到输出文件夹' : '加了页码的 PDF 已开始下载');
    } catch (e) {
      failToast(e, '产物保存失败');
      logNote(c.name, '加页码', '加好了但没存下', (e && e.message) || String(e), 'warn');
    }
  }

  /* ---------------- 转方向：只改每页的 /Rotate，正文 / 批注 / 书签一个字节不动 ---------------- */
  U.rot = null;
  var ROT_MODE_CN = { add: '在当前方向上再转', set: '直接设为' };

  function rotOpts(total) {
    var o = {};
    o.angle = Number($('#rotAngle').value) || 0;
    o.mode = $('#rotMode').value === 'set' ? 'set' : 'add';
    if (o.mode === 'add' && (((o.angle % 360) + 360) % 360) === 0) {
      throw new Error('「在当前方向上再转 0°」等于没转；要把方向清零，请把「怎么算」改成「直接设为」。');
    }
    var txt = String($('#rotPages').value || '').trim();
    if (!txt) { o.pages = 'all'; return o; }
    o.pages = pageList(txt, total);
    return o;
  }

  function rotFail(e) {
    var msg = (e && e.message) || String(e);
    var c = cur();
    $('#rotSum').textContent = '';
    $('#rotList').innerHTML = '<li><span class="warn">没能转好：</span>' + PT.escapeHtml(msg) + '</li>';
    if (c) logNote(c.name, '转方向', '没动手（已拦下）', msg, 'warn');
    toast(msg, true);
  }

  function openRotBox() {
    var c = cur();
    if (!c) return;
    if (c.kind !== 'pdf') return toast('转方向只支持 PDF', true);
    var box = $('#rotBox');
    box.hidden = false;
    box.scrollIntoView({ block: 'nearest' });
    U.pn = null; $('#pnBox').hidden = true;
    $('#rotSum').textContent = '选好转多少、转哪几页，点「生成转好方向的副本」';
    $('#rotList').innerHTML = '';
    $('#rotAngle').value = '90';
    $('#rotMode').value = 'add';
    $('#rotPages').value = '';
    U.rot = null;
  }

  function rotRows(res) {
    var rows = [];
    rows.push(['怎么转', 'muted', ROT_MODE_CN[res.mode] + ' ' + res.angle + '°']);
    rows.push(['动了哪些页', 'muted', '这一份 ' + res.total + ' 页，选了 ' + res.selected + ' 页，转了 ' + res.changed + ' 页' +
      (res.unchanged ? '；' + res.unchanged + ' 页本来就是这个方向，没动' : '')]);
    if (res.ignored && res.ignored.length) {
      rows.push(['页码写超了范围', 'warn', res.ignored.join('、') + ' 在这份里不存在，已忽略']);
    }
    if (res.check) {
      var bad = res.check.rotBad || res.check.contentBad;
      var why = [];
      if (res.check.rotBad) why.push(res.check.rotBad + ' 页转向对不上（第 ' + res.check.rotBadPages.join('、') + ' 页）');
      if (res.check.contentBad) why.push(res.check.contentBad + ' 页正文变了（第 ' + res.check.contentBadPages.join('、') + ' 页）');
      rows.push(['自查', bad ? 'warn' : 'ok', bad
        ? why.join('；')
        : '逐页重读产物：' + res.check.pages + ' 页的转向与写进去的一致，每页正文指纹与原件相同']);
    }
    rows.push(['正文', 'muted', '只改了每页的方向标记，内容流原样保留']);
    return rows;
  }

  function paintRot(res, base) {
    var bad = res.check && (res.check.rotBad || res.check.contentBad);
    $('#rotSum').innerHTML = '<span class="' + (bad ? 'warn' : 'ok') + '">' + (bad ? '转了但自查有出入' : '转好了') +
      '</span><span class="muted"> · ' + res.changed + ' 页（' + ROT_MODE_CN[res.mode] + ' ' + res.angle + '°）' +
      (res.unchanged ? ' · ' + res.unchanged + ' 页本来就是这个方向' : '') + '</span>';
    var rows = rotRows(res);
    rows.push(['产物', 'muted', base + '（' + PT.fmtSize(res.inputBytes) + ' → ' + PT.fmtSize(res.outputBytes) + '）']);
    $('#rotList').innerHTML = rows.map(function (r) {
      return '<li><span class="' + r[1] + '">' + r[0] + '：</span>' + PT.escapeHtml(r[2]) + '</li>';
    }).join('');
  }

  function logRotTrail(c, res, base) {
    if (res.ignored && res.ignored.length) {
      logNote(c.name, '转方向', '页码写超了范围', res.ignored.join('、') + ' 在这份里不存在，已忽略', 'warn');
    }
    if (res.check && (res.check.rotBad || res.check.contentBad)) {
      logNote(c.name, '转方向', '自查有出入',
        (res.check.rotBad ? res.check.rotBad + ' 页转向对不上' : '') +
        (res.check.contentBad ? ' · ' + res.check.contentBad + ' 页正文变了' : ''), 'warn');
    }
    logNote(c.name, '转方向', '转了 ' + res.changed + ' 页',
      ROT_MODE_CN[res.mode] + ' ' + res.angle + '°' +
      (res.unchanged ? ' · ' + res.unchanged + ' 页本来就是这个方向' : '') +
      ' · ' + PT.fmtSize(res.inputBytes) + ' → ' + PT.fmtSize(res.outputBytes) +
      ' · 仍是 ' + res.total + ' 页 · 正文没改（' + base + '）',
      res.check && (res.check.rotBad || res.check.contentBad) ? 'warn' : 'ok');
  }

  async function runRotate() {
    var c = cur();
    if (!c) return;
    if (c.kind !== 'pdf') return toast('转方向只支持 PDF', true);
    var total = c.info && c.info.count ? c.info.count : 0;
    var opts;
    try { opts = rotOpts(total); } catch (e) { return rotFail(e); }
    $('#rotSum').textContent = '正在转…';
    $('#rotList').innerHTML = '';
    var src;
    try { src = await checkSource(c); } catch (e) { return rotFail(e); }
    var res;
    try {
      res = await PT.pdf.rotatePages(src, opts);
    } catch (e) {
      return rotFail(e);
    }
    var base = PT.stripExt(c.name) + '_已旋转.pdf';
    try {
      var out = await PT.emitOutputs([{ name: base, data: res.bytes }], PT.stripExt(c.name) + '_已旋转');
      U.rot = { entry: c, res: res, at: new Date().toLocaleString() };
      paintRot(res, base);
      logRotTrail(c, res, base);
      if (res.ignored && res.ignored.length) toast('转好了，但填的几个页码不在这份里、已忽略', true);
      else toast(out.kind === 'dir' ? '转好方向的 PDF 已存到输出文件夹' : '转好方向的 PDF 已开始下载');
    } catch (e) {
      failToast(e, '产物保存失败');
      logNote(c.name, '转方向', '转好了但没存下', (e && e.message) || String(e), 'warn');
    }
  }

  /* ---------------- 拼图（几合 1）：每格一页、等比缩放、按 /Rotate 转正；正文一个字节都不改 ---------------- */
  U.nup = null;
  var NUP_SHEET_CN = { source: '跟原件一样大', a3: 'A3', a4: 'A4', a5: 'A5', b4: 'B4', letter: 'Letter', legal: 'Legal', tabloid: 'Tabloid', custom: '自己填的' };

  function nupNum(sel, label, lo, hi) {
    var v = String($(sel).value || '').trim();
    if (!v) return null;
    var n = Number(v);
    if (!isFinite(n)) throw new Error(label + '得是个数（现在是 ' + v + '）');
    if (n < lo || n > hi) throw new Error(label + '只能在 ' + lo + '～' + hi + ' 之间（现在是 ' + v + '）');
    return n;
  }

  function nupOpts(total) {
    var o = {};
    var r = nupNum('#nupRows', '每列几张（行）', 1, 12); if (r !== null) o.rows = r;
    var c = nupNum('#nupCols', '每行几张（列）', 1, 12); if (c !== null) o.cols = c;
    var ord = document.querySelector('input[name=nuporder]:checked');
    o.order = ord ? ord.value : 'row';
    if ($('#nupBooklet').checked) o.booklet = true;
    if ($('#nupUniform').checked) o.uniform = true;
    o.annots = $('#nupAnnots').checked;
    o.flat = $('#nupFlat').checked;
    o.outline = $('#nupOutline').checked;
    if (o.outline && $('#nupOutlineSrc').checked) o.outlineSource = true;
    o.pageNum = $('#nupPageNum').checked;
    var sk = $('#nupSheet').value;
    if (sk === 'custom') {
      var w = nupNum('#nupW', '纸宽', 8, 4000), h = nupNum('#nupH', '纸高', 8, 4000);
      if (w === null || h === null) throw new Error('选了「自己填」，纸的宽和高都得填上（单位是磅）');
      o.sheet = [w, h];
    } else if (sk) o.sheet = sk;
    o.orient = $('#nupLand').checked ? 'l' : 'p';
    var mg = nupNum('#nupMargin', '边距', 0, 300); if (mg !== null) o.margin = mg;
    var gp = nupNum('#nupGap', '格距', 0, 400); if (gp !== null) o.gap = gp;
    o.border = $('#nupBorder').checked;
    var txt = String($('#nupPages').value || '').trim();
    if (!txt) { o.pages = 'all'; return o; }
    o.pages = pageList(txt, total);
    return o;
  }

  function nupFail(e) {
    var msg = (e && e.message) || String(e);
    var c = cur();
    $('#nupSum').textContent = '';
    $('#nupList').innerHTML = '<li><span class="warn">没能拼好：</span>' + PT.escapeHtml(msg) + '</li>';
    if (c) logNote(c.name, '拼图', '没动手（已拦下）', msg, 'warn');
    toast(msg, true);
  }

  function openNupBox() {
    var c = cur();
    if (!c) return;
    if (c.kind !== 'pdf') return toast('拼图只支持 PDF', true);
    var box = $('#nupBox');
    box.hidden = false;
    box.scrollIntoView({ block: 'nearest' });
    $('#nupSum').textContent = '填好每行几张、每列几张，点「生成拼好的副本」';
    $('#nupList').innerHTML = '';
    $('#nupPages').value = '';
    $('#nupBooklet').checked = false;
    $('#nupUniform').checked = false;
    $('#nupAnnots').checked = true;
    $('#nupFlat').checked = true;
    $('#nupOutline').checked = true;
    $('#nupOutlineSrc').checked = false;
    $('#nupPageNum').checked = false;
    $('#nupCapOn').checked = false;
    $('#nupCapMB').value = '5';
    syncNupBooklet();
    syncNupOutline();
    U.nup = null;
  }

  /* 小册子只有「一行两格」这一种摆法（一道折缝折出来一页才正好是一格），
     所以勾上以后行列与排列方式锁死、纸默认横过来，界面不许留着用户原来填的 2 行 1 列装没事 */
  function syncNupBooklet() {
    var bk = $('#nupBooklet').checked;
    $('#nupRows').disabled = $('#nupCols').disabled = bk;
    $$('input[name=nuporder]').forEach(function (r) { r.disabled = bk; });
    if (bk) {
      $('#nupRows').value = '1';
      $('#nupCols').value = '2';
      $('#nupLand').checked = true;
      $('#nupBookletNote').textContent = '已固定 1 行 2 列 · 纸横过来放（想竖着排就自己取消「纸横过来放」）· 页数凑不满一张纸的正反两面就补白页';
    } else {
      $('#nupRows').value = '';
      $('#nupCols').value = '';
      $('#nupBookletNote').textContent = '勾上就固定一张纸正反各摆 2 页，页序按折完以后的读序重排，凑不满的尾巴补白页';
    }
  }

  /* 书签目录总开关关了就没什么可「沿用」，把子选项一起锁上；重新勾上时保留原来的选择 */
  function syncNupOutline() {
    $('#nupOutlineSrc').disabled = !$('#nupOutline').checked;
  }

  function paintNup(res, base) {
    var n = res.nup, c = cur();
    var bk = n.booklet || null;
    var r1 = function (v) { return Math.round(v * 10) / 10; };
    var line = n.rows + ' 行 × ' + n.cols + ' 列（一张摆 ' + n.per + ' 页）· 纸 ' +
      (NUP_SHEET_CN[n.sheetName] || n.sheetName) + ' ' + r1(n.sheet[0]) + '×' + r1(n.sheet[1]) + ' 磅' +
      (n.sheet[0] > n.sheet[1] ? '（横放）' : '') + ' · 边距 ' + n.margin + ' · 格距 ' + n.gap +
      (n.border ? ' · 每格描边' : '') + (n.uniform ? ' · 整张纸统一缩放' : '') +
      (bk ? '' : ' · ' + (n.order === 'col' ? '先竖着填满一列' : '先横着填满一行')) +
      ' · 每格 ' + r1(n.cell[0]) + '×' + r1(n.cell[1]) + ' 磅';
    var scale = '缩放从 ' + n.minScale + ' 到 ' + n.maxScale +
      (n.tiny ? '（有 ' + n.tiny + ' 格缩到不足四分之一，字会很细）' : '');
    $('#nupSum').textContent = bk
      ? n.pagesIn + ' 页配成 ' + bk.faces + ' 面（' + Math.ceil(bk.faces / 2) + ' 张纸的正反两面）' +
        (bk.blanks ? '，补了 ' + bk.blanks + ' 格空白' : '')
      : n.placed + ' 页拼成 ' + n.sheets + ' 张' + (n.empty ? '，末张空着 ' + n.empty + ' 格' : '');
    var rows = bk
      ? (bk.grid || []).map(function (g, gi) {
          var ps = n.perSheet[gi] || {};
          return '<li><span>第 ' + (gi + 1) + ' 面</span><span class="muted">第 ' + (Math.floor(gi / 2) + 1) + ' 张纸' +
            (gi % 2 ? '反面' : '正面') + '：左格' + (g[0] ? '原第 ' + g[0] + ' 页' : '空白') +
            ' · 右格' + (g[1] ? '原第 ' + g[1] + ' 页' : '空白') +
            (ps.scales ? ' · 缩放 ' + ps.scales : '') + '</span></li>';
        }).join('')
      : (n.perSheet || []).map(function (s) {
          return '<li><span>第 ' + s.sheet + ' 张</span><span class="muted">放了原第 ' + s.pages + ' 页（' + s.filled +
            ' 格有页）· 各格缩放 ' + s.scales + '</span></li>';
        }).join('');
    var bad = n.check && n.check.mismatch && n.check.mismatch.length
      ? '<li><span class="warn">自查有出入：</span>' + PT.escapeHtml(n.check.mismatch.join('，')) + '</li>' : '';
    var an = n.annots || null;
    var annotsTxt = '';
    if (an) {
      if (!an.on) {
        annotsTxt = '批注和链接没搬（按你的选择）';
      } else if (!an.carried && !an.widgets) {
        annotsTxt = '原件没有可搬的批注';
      } else {
        annotsTxt = '批注搬了 ' + an.carried + ' 条';
        if (an.links) {
          annotsTxt += '（链接 ' + an.links + ' 条' +
            (an.linksMapped ? '，' + an.linksMapped + ' 条跳到目标页所在的那张纸' : '') +
            (an.linksDropped ? '，' + an.linksDropped + ' 条的目标页没拼进来、留成死链' : '') + '）';
        }
        if (an.widgets) annotsTxt += ' · 表单控件 ' + an.widgets + ' 个不搬成活控件（拼完填不了）';
        if (an.popups) annotsTxt += ' · 弹窗 ' + an.popups + ' 个不带';
        if (an.replies) annotsTxt += ' · ' + an.replies + ' 条回复不再跟原批注串在一起';
      }
    }
    /* 控件的值是否印到纸上：这是「屏幕上看得见、打出来没有」的唯一一句实话，有一句就得说一句 */
    var fl = n.flat || null;
    var flatTxt = '';
    if (fl && fl.widgets) {
      if (!fl.on) flatTxt = '控件上填的值没印到纸上（' + fl.widgets + ' 个控件，拼完在纸上看不到）';
      else if (!fl.drawn) flatTxt = fl.widgets + ' 个控件都没有外观流，值印不出来（原件里就没存画好的样子）';
      else {
        flatTxt = '控件上填的值已印到纸面 ' + fl.drawn + ' 处（拼完不能再填）';
        if (fl.noAp) flatTxt += '，另有 ' + fl.noAp + ' 个没有外观流、印不出来';
      }
    }
    var ol = n.outline || null;
    var olTxt = '';
    if (ol) {
      if (!ol.on) olTxt = '没生成书签目录（按你的选择）';
      else if (ol.err) olTxt = '书签没写成（' + ol.err + '）';
      else if (ol.mode === 'source') {
        olTxt = '书签沿用原件 ' + ol.items + ' 条（' + ol.mapped + ' 条能点到纸上' +
          (ol.dropped ? '，' + ol.dropped + ' 条指向没拼进来的页、已丢' : '') + '）';
      } else if (ol.fallback === 'empty') {
        olTxt = '原件没有书签，已按每页一条生成 ' + ol.items + ' 条';
      } else {
        olTxt = '书签目录 ' + ol.items + ' 条（每页一条，跳到这一页缩放后的左上角）' +
          (ol.dup ? '，同一页拼多格去重 ' + ol.dup + ' 条' : '');
      }
    }
    var pn = n.pageNum || null;
    var pnTxt = '';
    if (pn && pn.on) {
      pnTxt = '每格印原页码 ' + pn.drawn + ' 处（' + pn.size + ' 磅小字，底部居中）' +
        (pn.skipped ? '，' + pn.skipped + ' 格太小没印' : '');
    }
    /* 体积上限：达标就说压到多少，压不动就说「还是超」，两种结果不许用同一句话 */
    var cp = res.cap || null;
    var capTxt = '';
    if (cp) {
      if (!cp.ok) capTxt = '压到最小还是 ' + PT.fmtSize(cp.toBytes) + '，仍超上限 ' + cp.targetMB + ' MB';
      else if (cp.alreadyUnder) capTxt = '体积没超上限 ' + cp.targetMB + ' MB，没压';
      else capTxt = '压到 ' + PT.fmtSize(cp.toBytes) + '（上限 ' + cp.targetMB + ' MB）' +
        (cp.fonted ? '，其中 ' + cp.fonted + ' 份瘦了嵌入字体' : '');
    }
    $('#nupList').innerHTML = rows + '<li><span class="muted">' + PT.escapeHtml(line) + '｜' + scale + '｜' +
      (bk ? PT.escapeHtml('小册子：' + bk.hint + '，折缝在左边；空白格是补的页，纸上不画东西｜') : '') +
      PT.fmtSize(res.inputBytes) + ' → ' + PT.fmtSize(res.outputBytes) + '｜正文没改，存成了 ' + PT.escapeHtml(base) +
      (annotsTxt ? '｜' + PT.escapeHtml(annotsTxt) : '') +
      (flatTxt ? '｜' + PT.escapeHtml(flatTxt) : '') +
      (olTxt ? '｜' + PT.escapeHtml(olTxt) : '') +
      (pnTxt ? '｜' + PT.escapeHtml(pnTxt) : '') +
      (capTxt ? '｜' + PT.escapeHtml(capTxt) : '') + '</li>' + bad;
    if (c) {
      logNote(c.name, '拼图', bk ? '小册子 ' + n.placed + ' 页配成 ' + n.sheets + ' 面'
        : n.placed + ' 页拼成 ' + n.sheets + ' 张', line + ' · ' + scale +
        (bk ? ' · ' + bk.hint + ' · 补白 ' + bk.blanks + ' 格' : '') + ' · ' +
        PT.fmtSize(res.inputBytes) + ' → ' + PT.fmtSize(res.outputBytes) + ' · 正文没改' +
        (an && an.on && an.carried ? ' · 批注 ' + an.carried + ' 条（链接 ' + an.links + ' 条，落位 ' +
          an.linksMapped + '，死链 ' + an.linksDropped + '）' : '') +
        (an && !an.on ? ' · 批注和链接按选择没搬' : '') +
        (fl && fl.widgets ? (fl.on && fl.drawn ? ' · 控件值印到纸面 ' + fl.drawn + ' 处'
          : ' · 控件值没印到纸上（' + fl.widgets + ' 个）') : '') +
        (ol && ol.on && !ol.err ? ' · 书签 ' + (ol.mode === 'source' ? '沿用原件 ' : '') + ol.items + ' 条' +
          (ol.mode === 'source'
            ? '（落位 ' + ol.mapped + '，丢 ' + ol.dropped + '）'
            : (ol.dup ? '（去重 ' + ol.dup + '）' : '') +
              (ol.fallback === 'empty' ? '（原件无书签，回退每页一条）' : '')) : '') +
        (ol && !ol.on ? ' · 书签目录按选择没生成' : '') +
        (pn && pn.on ? ' · 每格印页码 ' + pn.drawn + ' 处' + (pn.skipped ? '（' + pn.skipped + ' 格太小没印）' : '') : '') +
        (cp ? ' · 上限 ' + cp.targetMB + ' MB：' +
          (cp.ok ? (cp.alreadyUnder ? '没超、没压' : '已压到 ' + cp.toBytes + ' 字节') : '压不进去（最小 ' + cp.toBytes + ' 字节）')
          : ''),
        (n.placed && (!cp || cp.ok)) ? 'ok' : 'warn');
    }
  }

  async function runNup() {
    var c = cur();
    if (!c) return;
    if (c.kind !== 'pdf') return toast('拼图只支持 PDF', true);
    var total = c.info && c.info.count ? c.info.count : 0;
    var opts;
    try { opts = nupOpts(total); } catch (e) { return nupFail(e); }
    var cap = 0;
    try {
      if ($('#nupCapOn').checked) {
        var cv = String($('#nupCapMB').value || '').trim();
        if (!cv) throw new Error('勾了「每份产物不超过」，得填上上限（单位 MB）');
        cap = Number(cv);
        if (!isFinite(cap) || cap < 0.02 || cap > 2048) throw new Error('每份上限得在 0.02～2048 MB 之间（现在是 ' + cv + '）');
      }
    } catch (e) { return nupFail(e); }
    $('#nupSum').textContent = '正在拼图…';
    $('#nupList').innerHTML = '';
    var src;
    try { src = await checkSource(c); } catch (e) { return nupFail(e); }
    var res;
    try { res = await PT.pdf.nUp(src, opts); } catch (e) { return nupFail(e); }
    var n = res.nup;
    var stem = PT.stripExt(c.name) + (n.booklet ? '_小册子' : '_拼图' + n.rows + 'x' + n.cols);
    var base = stem + '.pdf';
    /* 一整张纸上缩着好几页照片时，拼完常常大到发不出去：接上拆分 / 整理 / 合并用的那条「每份上限」。
       压不动就交出压到最小的那份并照实说「还是超」，不在面板上假装达标。 */
    if (cap) {
      var capTarget = cap * 1024 * 1024;
      if (res.bytes.length > capTarget) {
        $('#nupSum').textContent = '正在把拼好的 PDF 压到 ' + cap + ' MB 以内…';
        var capOne, capRes;
        try {
          capOne = [{ name: base, data: res.bytes }];
          capRes = await PT.pdf.capOutputs(capOne, cap, {});
        } catch (e) { return nupFail(e); }
        res.bytes = capOne[0].data;
        res.outputBytes = res.bytes.length;
        res.cap = { on: true, targetMB: cap, targetBytes: capRes.targetBytes,
                    fromBytes: capRes.beforeBytes, toBytes: res.bytes.length,
                    ok: res.bytes.length <= capRes.targetBytes, capped: capRes.capped > 0,
                    fonted: capRes.fonted };
      } else {
        res.cap = { on: true, targetMB: cap, targetBytes: Math.round(capTarget),
                    fromBytes: res.bytes.length, toBytes: res.bytes.length,
                    ok: true, alreadyUnder: true, capped: false, fonted: 0 };
      }
      $('#nupSum').textContent = '正在拼图…';
    }
    try {
      var out = await PT.emitOutputs([{ name: base, data: res.bytes }], stem);
      U.nup = { entry: c, res: res, at: new Date().toLocaleString() };
      paintNup(res, base);
      if (!n.placed) toast('一页都没拼上去，纸太小或格子太多', true);
      else toast(out.kind === 'dir' ? '拼好的 PDF 已存到输出文件夹' : '拼好的 PDF 已开始下载');
    } catch (e) {
      failToast(e, '产物保存失败');
      if (c) logNote(c.name, '拼图', '拼好了但没存下', (e && e.message) || String(e), 'warn');
    }
  }

  (PT.ui = PT.ui || {}).pdfops = {
    openMark: openMarkBox, runMark: runWatermark, pickWm: wmPickFile,
    syncWmPos: syncWmPos, syncWmKind: syncWmKind,
    openPn: openPnBox, runPn: runPagenum,
    openRot: openRotBox, runRot: runRotate,
    openNup: openNupBox, runNup: runNup,
    syncNupBooklet: syncNupBooklet, syncNupOutline: syncNupOutline
  };
})(window);
