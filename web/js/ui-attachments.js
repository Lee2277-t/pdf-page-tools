/* 内嵌附件面板：清单只读，点「全部导出」才解出内容。
   首屏（app.js）只留 openAtts / exportAtts / runAttDelete 三个同名入口，
   点「查看附件」时才由 PT.ensureGroup('ui-att') 取这一份；单文件构建
   （build_single.py）把同一份内联进 data-pt-src 占位，file:// 双击依旧零外部请求。
   公共工具从 PT.app 取：和首屏是同一份 toast / 当前文件 / 留痕。 */
(function (global) {
  'use strict';
  var PT = global.PT;
  var A = PT.app;
  var $ = A.$, $$ = A.$$;
  var U = A.uiState;                 // 换文件就收起面板：和首屏读写同一个对象
  var cur = A.cur, toast = A.toast, failToast = A.failToast, logNote = A.logNote;

  async function openAtts() {
    var c = cur();
    if (!c) return;
    if (c.kind !== 'pdf') return toast('内嵌附件只支持 PDF', true);
    var box = $('#attBox');
    box.hidden = false;
    box.scrollIntoView({ block: 'nearest' });
    $('#attSum').textContent = '正在读附件…';
    $('#attList').innerHTML = '';
    $('#attRes').hidden = true;
    $('#attRes').innerHTML = '';
    $('#btnAttAll').hidden = true;
    $('#btnAttDel').hidden = true;
    $('#btnAttDelAll').hidden = true;
    U.att = null;
    try {
      var r = await PT.pdf.attachments(c.buf.slice(0));
      U.att = { entry: c, res: r };
      renderAtts();
      logNote(c.name, '附件', '读到了', r.count + ' 个 · 可读 ' + r.readable + ' 个',
        r.readable === r.count ? 'ok' : 'warn');
    } catch (e) {
      var msg = (e && e.message) || String(e);
      $('#attSum').textContent = '';
      $('#attList').innerHTML = '<li><span class="warn">没能读附件：</span>' + PT.escapeHtml(msg) + '</li>';
      logNote(c.name, '附件', '读不了', msg, 'warn');
    }
  }

  function renderAtts() {
    var r = U.att.res;
    var extra = [];
    if (r.sources && r.sources.af) extra.push('/AF 关联 ' + r.sources.af + ' 个');
    if (r.sources && r.sources.annot) extra.push('页面批注 ' + r.sources.annot + ' 个');
    $('#attSum').textContent = r.count + ' 个 · 可读 ' + r.readable + ' 个' +
      (extra.length ? ' · 其中 ' + extra.join('、') : '') +
      (r.readable < r.count ? ' · 解不出的照实列在下面' : '');
    var html = [];
    for (var i = 0; i < r.files.length; i++) {
      var f = r.files[i];
      var from = f.source === 'af' ? ' · 来自 /AF 关联' : f.source === 'annot' ? ' · 来自页面批注' : '';
      html.push('<li><label><input type="checkbox" class="attPick" data-att="' + PT.escapeHtml(f.name) + '"> ' +
        '<span class="' + (f.ok ? 'ok' : 'warn') + '">' + (f.ok ? '可导出' : '解不出') + '</span> ' +
        PT.escapeHtml(f.name) + ' · ' + (f.size ? PT.fmtSize(f.size) : '大小未知') +
        (f.desc ? ' · ' + PT.escapeHtml(f.desc) : '') +
        (f.alias && f.alias.length ? ' · 别名：' + PT.escapeHtml(f.alias.join('、')) : '') +
        (from ? '<span class="muted">' + from + '</span>' : '') +
        (f.ok ? '' : '<br><span class="muted">' + PT.escapeHtml(f.why || '原因不明') + '</span>') + '</label></li>');
    }
    if (!r.files.length) html.push('<li><span class="muted">这份没有内嵌附件。</span></li>');
    $('#attList').innerHTML = html.join('');
    $('#btnAttAll').hidden = !r.readable;
    $('#btnAttDel').hidden = !r.files.length;
    $('#btnAttDelAll').hidden = !r.files.length;
  }

  async function exportAtts() {
    if (!U.att || !U.att.res.readable) return toast('先打开附件面板，且要有能解出的附件', true);
    var outs = [];
    U.att.res.files.forEach(function (f) {
      if (f.ok && f.bytes) outs.push({ name: f.safe, data: f.bytes });
    });
    if (!outs.length) return toast('没有能解出的附件', true);
    try {
      var res = await PT.emitOutputs(outs, PT.stripExt(U.att.entry.name) + '_附件');
      var skipped = U.att.res.count - outs.length;
      toast((res.kind === 'dir' ? '附件已存到输出文件夹' : '附件已开始下载') +
        '：' + outs.length + ' 个' + (skipped ? '，另有 ' + skipped + ' 个解不出（面板里有原因）' : ''));
      logNote(U.att.entry.name, '附件导出', '导出了 ' + outs.length + ' 个',
        outs.map(function (x) { return x.name; }).join(' / '), skipped ? 'warn' : 'ok');
    } catch (e) {
      failToast(e, '导出失败');
    }
  }

  function pickAttNames() {
    var names = [];
    $$('#attList .attPick').forEach(function (el) {
      if (el.checked) names.push(el.getAttribute('data-att'));
    });
    return names;
  }

  function attDelRows(res, all) {
    var rows = [];
    rows.push(['怎么删', 'muted', all ? '全部删除' : '按名字：' + res.removed.map(function (x) { return x.name; }).join('、')]);
    var gone = res.removed.map(function (x) { return x.name + '（' + PT.fmtSize(x.size) + '）'; });
    rows.push(['删掉了', res.removedCount ? 'ok' : 'warn', res.removedCount
      ? res.removedCount + ' 个：' + gone.join('、')
      : '一个也没删（名字没对上任何附件）']);
    if (res.notFound && res.notFound.length) {
      rows.push(['没对上', 'warn', res.notFound.join('、') + ' 在这份里找不到，没动']);
    }
    if (res.removedCount) {
      rows.push(['留下的', 'muted', res.kept.length + ' 个' + (res.kept.length
        ? '：' + res.kept.slice(0, 4).map(function (x) { return x.name; }).join('、') +
          (res.kept.length > 4 ? ' 等' : '')
        : '')]);
      rows.push(['目录回收', 'muted', '整份重扫可达性，删掉了 ' + res.purged + ' 个没人引用的对象' +
        (res.stranded && res.stranded.length
          ? '；另有 ' + res.stranded.length + ' 个附件还被别处引用，字节留着：' + res.stranded.join('、')
          : '')]);
      if (res.check) {
        rows.push(['自查', res.check.ok ? 'ok' : 'warn', res.check.ok
          ? '重开产物：仍是 ' + res.check.pages + ' 页，留下 ' + res.check.kept + ' 个附件，删掉的名字一个也不剩'
          : res.check.problems.join('；')]);
      }
    }
    return rows;
  }

  async function runAttDelete(all) {
    if (!U.att) return toast('先点「查看附件」把清单读出来', true);
    var c = U.att.entry;
    var names = pickAttNames();
    if (!all && !names.length) return toast('先勾上要删的附件；想全删请点「全部删除」', true);
    $('#attRes').hidden = false;
    $('#attRes').innerHTML = '<li><span class="muted">正在删…</span></li>';
    var res;
    try {
      res = await PT.pdf.attachmentsRemove(c.buf.slice(0), { names: names, all: all });
    } catch (e) {
      var msg = (e && e.message) || String(e);
      $('#attRes').innerHTML = '<li><span class="warn">没能删：</span>' + PT.escapeHtml(msg) + '</li>';
      logNote(c.name, '附件删除', '没动手（已拦下）', msg, 'warn');
      return toast(msg, true);
    }
    if (!res.removedCount) {
      var rows0 = attDelRows(res, all);
      $('#attRes').innerHTML = rows0.map(function (r) {
        return '<li><span class="' + r[1] + '">' + r[0] + '：</span>' + PT.escapeHtml(r[2]) + '</li>';
      }).join('');
      logNote(c.name, '附件删除', '一个也没删',
        (res.notFound && res.notFound.length ? res.notFound.join('、') + ' 没对上' : '这份没有内嵌附件'), 'warn');
      return toast('名字没对上任何附件，一个字节都没改', true);
    }
    var base = PT.stripExt(c.name) + '_附件已删.pdf';
    try {
      var out = await PT.emitOutputs([{ name: base, data: res.bytes }], PT.stripExt(c.name) + '_附件已删');
      var rows = attDelRows(res, all);
      rows.push(['产物', 'muted', base + '（' + PT.fmtSize(res.inputBytes) + ' → ' + PT.fmtSize(res.outputBytes) + '）']);
      $('#attRes').innerHTML = rows.map(function (r) {
        return '<li><span class="' + r[1] + '">' + r[0] + '：</span>' + PT.escapeHtml(r[2]) + '</li>';
      }).join('');
      logNote(c.name, '附件删除', '删掉了 ' + res.removedCount + ' 个',
        res.removed.map(function (x) { return x.name; }).join('、') +
        ' · 留下 ' + res.kept.length + ' 个 · 回收 ' + res.purged + ' 个对象' +
        ' · ' + PT.fmtSize(res.inputBytes) + ' → ' + PT.fmtSize(res.outputBytes) +
        ' · 仍是 ' + res.check.pages + ' 页（' + base + '）',
        res.check && res.check.ok ? 'ok' : 'warn');
      if (res.check && !res.check.ok) toast('删好了，但自查有出入：' + res.check.problems.join('；'), true);
      else toast(out.kind === 'dir' ? '删好附件的 PDF 已存到输出文件夹' : '删好附件的 PDF 已开始下载');
    } catch (e) {
      failToast(e, '产物保存失败');
      logNote(c.name, '附件删除', '删好了但没存下', (e && e.message) || String(e), 'warn');
    }
  }

  (PT.ui = PT.ui || {}).att = { open: openAtts, exportAll: exportAtts, remove: runAttDelete };
})(window);
