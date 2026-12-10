/* 表单字段面板：读清单 → 改值 → 另存副本（只改字段的值，版面一个字不动）。
   点「填表格字段」才由 PT.ensureGroup('ui-form') 取这一份；单文件构建把它内联进
   data-pt-src 占位，file:// 双击照样能用。公共工具从 PT.app 取。 */
(function (global) {
  'use strict';
  var PT = global.PT;
  var A = PT.app;
  var $ = A.$, $$ = A.$$;
  var U = A.uiState;
  var cur = A.cur, toast = A.toast, failToast = A.failToast, logNote = A.logNote;
  var checkSource = A.checkSource;
  var csvCell = PT.uiReport.csvCell;

  /* ---------------- 表单字段：读清单 → 改值 → 另存副本（只改字段的值，版面一个字不动） ---------------- */
  U.form = null;

  function formTypeLabel(g) {
    if (g.ft === 'Sig') return '签名字段';
    if (g.ft === 'Tx') return g.password ? '密码框' : (g.fileSelect ? '附件框' : (g.multiline ? '多行文本' : '文本'));
    if (g.ft === 'Btn') return g.pushbutton ? '按钮' : (g.radio ? '单选（' + g.states.length + ' 个选项）' : '勾选框');
    if (g.ft === 'Ch') return g.multiselect ? '可多选的列表' : '下拉 / 列表';
    return g.ft ? ('类型为 /' + g.ft) : '认不出的字段';
  }

  /* 同名可能有好几条字典（单选组、跨页控件），面板上并成一行来填 */
  function formGroups(fields) {
    var out = [], idx = {};
    (fields || []).forEach(function (x) {
      if (x.bad || !x.full) return;
      var g = idx[x.full];
      if (!g) {
        g = idx[x.full] = {
          name: x.full, ft: x.ft, page: x.page || 0, entries: 0,
          states: [], hasOff: false, options: [], picked: '', vals: [], value: '',
          readOnly: true, multiline: false, password: false, fileSelect: false,
          pushbutton: false, radio: false, multiselect: false, sig: false
        };
        out.push(g);
      }
      g.entries++;
      if (!g.page) g.page = x.page || 0;
      g.readOnly = g.readOnly && x.readOnly;
      g.multiline = g.multiline || x.multiline;
      g.password = g.password || x.password;
      g.fileSelect = g.fileSelect || x.fileSelect;
      g.pushbutton = g.pushbutton || x.pushbutton;
      g.radio = g.radio || x.radio;
      g.multiselect = g.multiselect || x.multiselect;
      g.sig = g.sig || x.ft === 'Sig';
      if (x.ft === 'Btn') {
        x.states.on.forEach(function (s) { if (g.states.indexOf(s.text) < 0) g.states.push(s.text); });
        if (x.states.off) g.hasOff = true;
        if (x.value && x.value !== 'Off' && g.picked.indexOf(x.value) < 0) g.picked += (g.picked ? '、' : '') + x.value;
      } else {
        if (x.ft === 'Ch') {
          x.options.forEach(function (o) {
            if (!g.options.some(function (y) { return y.export === o.export; })) g.options.push(o);
          });
        }
        (x.values && x.values.length ? x.values : (x.value ? [x.value] : [])).forEach(function (v) {
          if (v && g.vals.indexOf(v) < 0) g.vals.push(v);
        });
      }
    });
    out.forEach(function (g) {
      g.type = formTypeLabel(g);
      g.current = g.ft === 'Btn' ? (g.picked || '没勾') : (g.vals.join('、') || '（空）');
      g.submit = g.ft === 'Btn' ? (g.picked || 'Off') : g.vals.join('、');
      /* 单选组本该只有一个选中项；有些工具（含 MuPDF 生成的夹具）把同名几条都写成选中，
         这种文件本身就不对，面板上必须说出来，否则用户看到「男、女」会以为工具读错了。 */
      g.conflict = (g.ft === 'Btn' && g.radio && g.picked.indexOf('、') >= 0) ? g.picked.split('、').length : 0;
      g.lock = g.sig ? '这是签好名的字段，本工具一律不碰（改了签名就作废）'
        : g.readOnly ? '这个字段被设为只读，写不进去'
        : g.password ? '密码框的值要加密存，这里不猜'
        : g.fileSelect ? '这个字段要的是附件文件，不是文字'
        : g.pushbutton ? '这是个按钮，按下触发动作，没有可填的值'
        : (g.ft !== 'Tx' && g.ft !== 'Btn' && g.ft !== 'Ch') ? '认不出的字段类型，不动它' : '';
      g.control = g.lock ? '' : (g.ft === 'Tx' ? (g.multiline ? 'area' : 'text')
        : g.ft === 'Btn' ? 'select' : (g.multiselect ? 'text' : 'select'));
    });
    return out;
  }

  function paintFormRows() {
    var html = U.form.groups.map(function (g, i) {
      var head = '<span class="fname">' + PT.escapeHtml(g.name) +
        '<i>' + (g.page ? '第 ' + g.page + ' 页 · ' : '没挂在页上 · ') + PT.escapeHtml(g.type) + '</i></span>';
      var ctl;
      if (g.control === 'select') {
        var opts = [];
        if (g.ft === 'Btn') {
          g.states.forEach(function (s) { opts.push([s, s]); });
          if (g.hasOff || !opts.length) opts.push(['Off', '不勾 / 取消']);
        } else {
          g.options.forEach(function (o) { opts.push([o.export, o.display || o.export]); });
        }
        ctl = '<select class="fval">' + opts.map(function (o) {
          return '<option value="' + PT.escapeHtml(o[0]) + '"' + (o[0] === g.submit ? ' selected' : '') + '>' +
            PT.escapeHtml(o[1]) + '</option>';
        }).join('') + '</select>';
        if (!opts.length) { g.lock = '这个字段在文件里没给出可选项，不知道能填什么'; g.control = ''; ctl = '<input class="fval" disabled>'; }
      } else if (g.control === 'area') {
        ctl = '<textarea class="fval" rows="2">' + PT.escapeHtml(g.submit) + '</textarea>';
      } else if (g.control === 'text') {
        ctl = '<input class="fval" type="text" value="' + PT.escapeHtml(g.submit) + '"' +
          (g.ft === 'Ch' ? ' placeholder="多个值用、隔开"' : '') + '>';
      } else {
        ctl = '<input class="fval" type="text" disabled value="' + PT.escapeHtml(g.vals.join('、') || '') + '">';
      }
      var note = g.lock ? '<span class="fnote warn">' + PT.escapeHtml(g.lock) + '</span>'
        : '<span class="fnote muted">现在填的是「' + PT.escapeHtml(g.current) + '」' +
          (g.entries > 1 ? ' · 同名 ' + g.entries + ' 条一起改' : '') + '</span>' +
          (g.conflict ? '<span class="fnote warn">这组里有 ' + g.conflict + ' 个选项同时被标成选中（文件本身就不对），' +
            '随便改一个就统一过来</span>' : '');
      return '<div class="formrow" data-i="' + i + '">' + head + ctl + note + '</div>';
    }).join('');
    $('#formList').innerHTML = html || '<p class="muted">这份没有可填的表单字段。</p>';
  }

  function openFormBox() {
    var c = cur();
    if (!c) return;
    if (c.kind !== 'pdf') return toast('填表格字段只支持 PDF', true);
    var box = $('#formBox');
    box.hidden = false;
    box.scrollIntoView({ block: 'nearest' });
    $('#formSum').textContent = '正在读字段…';
    $('#formList').innerHTML = '';
    $('#formOut').innerHTML = '';
    $('#btnFormExport').hidden = true;
    $('#formXfaWrap').hidden = true;
    $('#formDropXfa').checked = false;
    reloadForm();
  }

  async function reloadForm() {
    var c = cur();
    if (!c) return;
    $('#formSum').textContent = '正在读字段…';
    $('#formTip').textContent = '';
    var src;
    try { src = await checkSource(c); } catch (e) { return formFail(e); }
    var info;
    try { info = await PT.pdf.formFields(src, {}); } catch (e) { return formFail(e); }
    if (!info.hasForm || !info.total) {
      U.form = null;
      $('#formSum').textContent = '';
      $('#formList').innerHTML = '<p class="muted">这份 PDF 里没有表单字段（没有可填写的框）。</p>';
      logNote(c.name, '填表', '没有表单字段', info.pages + ' 页，一个可填字段也没有', 'muted');
      return;
    }
    U.form = { entry: c, info: info, groups: [], res: null };
    U.form.groups = formGroups(info.fields);
    paintFormRows();
    $('#formXfaWrap').hidden = !info.xfa;
    $('#formTip').textContent = '改过的行会描蓝，只有和原来不一样的才写进新副本';
    var sum = info.total + ' 条字段（文本 ' + info.counts.text + ' · 勾选/单选 ' + info.counts.button +
      ' · 下拉/列表 ' + info.counts.choice + (info.counts.sig ? ' · 签名 ' + info.counts.sig : '') + '）· ' + info.pages + ' 页' +
      (info.sigFlags ? ' · 有签名域' : '');
    $('#formSum').textContent = sum;
    U.form.headSum = sum;
    $('#btnFormExport').hidden = false;
    $$('#formList .fval').forEach(function (el) {
      el.addEventListener('input', markFormChanged);
      el.addEventListener('change', markFormChanged);
    });
  }

  function markFormChanged(e) {
    var row = e.target.closest ? e.target.closest('.formrow') : null;
    if (!row || !U.form) return;
    var g = U.form.groups[parseInt(row.getAttribute('data-i'), 10)];
    if (!g) return;
    var now = e.target.value;
    var same = g.ft === 'Tx' && !g.multiselect
      ? String(now).replace(/\r\n/g, '\n') === g.submit
      : String(now).trim() === String(g.submit).trim();
    row.className = 'formrow' + (same ? '' : ' changed');
    var touched = $$('#formList .formrow.changed').length;
    $('#formSum').textContent = touched ? '已经改了 ' + touched + ' 个字段，点「生成填好的副本」写进去' : U.form.headSum;
  }

  function formFills() {
    return $$('#formList .formrow.changed').map(function (row) {
      var g = U.form.groups[parseInt(row.getAttribute('data-i'), 10)];
      var el = row.querySelector('.fval');
      return { name: g.name, value: g.ft === 'Tx' && !g.multiselect ? el.value : String(el.value).trim() };
    }).filter(function (x) { return x.name; });
  }

  function formFail(e) {
    var msg = (e && e.message) || String(e);
    $('#formSum').textContent = '';
    $('#formList').innerHTML = '<li class="warn">' + PT.escapeHtml(msg) + '</li>';
    if (msg.indexOf('口令') >= 0) $('#formList').innerHTML += '<p class="muted">带口令的件先回到拆分页解锁，再来填表。</p>';
    var c = cur();
    if (c) logNote(c.name, '填表', '没动手（已拦下）', msg, 'warn');
  }

  async function runFillForm() {
    var c = cur();
    if (!c) return;
    if (!U.form || U.form.entry !== c) return toast('先读一遍字段再填', true);
    var fills = formFills();
    if (!fills.length) {
      $('#formOut').innerHTML = '<li><span class="muted">一个字也没改，不用生成新副本。</span></li>';
      return;
    }
    $('#formSum').textContent = '正在写入…';
    $('#formOut').innerHTML = '';
    var src;
    try { src = await checkSource(c); } catch (e) { return formFail(e); }
    var res;
    try {
      res = await PT.pdf.fillForm(src, fills, { dropXfa: !$('#formXfaWrap').hidden && $('#formDropXfa').checked });
    } catch (e) { return formFail(e); }
    U.form.res = res;
    if (!res.bytes) {
      paintFormOut(res, null);
      $('#formOut').innerHTML = '<li><span class="muted">这次没有任何值真的改动（填进去的和原来一样，或有 ' +
        (res.rejected.length + res.missing.length) + ' 个没写成），所以不落一份「什么都没改」的副本。</span></li>' +
        $('#formOut').innerHTML;
      $('#formSum').textContent = '没改动，所以没生成新副本（' + $('#formSum').textContent + '）';
      U.form.headSum = $('#formSum').textContent;
      logNote(c.name, '填表', '没改动（值和原来一样）', '请求 ' + res.asked + ' 个 · 拦下 ' + res.rejected.length + ' 个', 'warn');
      return;
    }
    var base = PT.stripExt(c.name) + '_已填表.pdf';
    try {
      var out = await PT.emitOutputs([{ name: base, data: res.bytes }], PT.stripExt(c.name) + '_填表');
      paintFormOut(res, out);
      U.form.headSum = $('#formSum').textContent;
      logFormTrail(c, res);
      if (res.verify.checked && res.verify.left) toast('写好了，但产物自查有 ' + res.verify.left + ' 个字段回读对不上，别当已填准', true);
      else if (res.rejected.length) toast('写了 ' + res.rows.length + ' 个字段，另有 ' + res.rejected.length + ' 个被拦下（下面写清楚为什么）', true);
      else toast(out.kind === 'dir' ? '填好的副本已存到输出文件夹' : '填好的副本已开始下载');
    } catch (e) {
      failToast(e, '产物保存失败');
      logNote(c.name, '填表', '改好了但没存下', (e && e.message) || String(e), 'warn');
    }
  }

  /* 压平表单：把纸面上的值固定下来（逐页把控件外观画进正文，再删控件与 /AcroForm）。
     签名 / XFA / 待重绘 / 缺外观的件由引擎当场拦下，理由原样转给使用者。 */
  async function runFlattenForm() {
    var c = cur();
    if (!c) return;
    if (c.kind !== 'pdf') return toast('压平表单只支持 PDF', true);
    var src;
    try { src = await checkSource(c); } catch (e) { return formFail(e); }
    $('#formSum').textContent = '正在压平…';
    $('#formOut').innerHTML = '';
    var res;
    try { res = await PT.pdf.flattenForm(src, {}); } catch (e) {
      var msg = (e && e.message) || String(e);
      $('#formSum').textContent = '';
      $('#formOut').innerHTML = '<li class="wrp"><span class="warn">没压平</span><span class="nm wt">' +
        PT.escapeHtml(msg) + '</span></li>';
      logNote(c.name, '压平表单', '没动手（已拦下）', msg, 'warn');
      toast(msg, true);
      return;
    }
    if (!res.total) {
      var why = (res.notes && res.notes[0]) || '这份没有表单字段';
      $('#formSum').textContent = '';
      $('#formOut').innerHTML = '<li><span class="muted">' + PT.escapeHtml(why) + '，不用压平。</span></li>';
      logNote(c.name, '压平表单', '没有表单字段', why, 'muted');
      return;
    }
    if (!res.check || !res.check.ok) {
      var bad = res.check && res.check.problems && res.check.problems.length
        ? res.check.problems.join('；') : '没拿到自查结果';
      $('#formSum').textContent = '';
      $('#formOut').innerHTML = '<li class="wrp"><span class="warn">产物自查没通过</span><span class="nm wt">' +
        PT.escapeHtml(bad) + '；这份没保存。</span></li>';
      logNote(c.name, '压平表单', '产物自查没通过', bad, 'warn');
      toast('压平后自查没通过，没保存', true);
      return;
    }
    var name = PT.stripExt(c.name) + '_表单已压平.pdf';
    try {
      var out = await PT.emitOutputs([{ name: name, data: res.bytes }], PT.stripExt(c.name) + '_压平表单');
      paintFlattenOut(res);
      logNote(c.name, '压平表单', '压平了 ' + res.drawn + ' 个控件',
        '逐页 ' + res.perPage.map(function (x) { return '第' + x.page + '页 ' + x.n + ' 个'; }).join('、') +
        ' · 回收 ' + res.purged + ' 个对象 · ' + PT.fmtSize(res.inputBytes) + ' → ' + PT.fmtSize(res.outputBytes) +
        ' · 仍是 ' + res.pages + ' 页', 'ok');
      toast(out.kind === 'dir' ? '压平好的副本已存到输出文件夹' : '压平好的副本已开始下载');
    } catch (e) {
      failToast(e, '产物保存失败');
      logNote(c.name, '压平表单', '压好了但没存下', (e && e.message) || String(e), 'warn');
    }
  }

  function paintFlattenOut(res) {
    var ft = res.byFt || {}, kinds = [];
    if (ft.Tx) kinds.push('文本 ' + ft.Tx);
    if (ft.Btn) kinds.push('勾选/单选 ' + ft.Btn);
    if (ft.Ch) kinds.push('下拉/列表 ' + ft.Ch);
    if (ft['?']) kinds.push('类型未知 ' + ft['?']);
    var li = [];
    li.push('<li class="wrp"><span class="ok">已压平</span><span class="nm wt">' + res.drawn +
      ' 个控件烘进纸面' + (kinds.length ? '（' + kinds.join(' · ') + '）' : '') +
      '，控件与 /AcroForm 都删掉了，纸面上还能选中、还能搜到这些字</span></li>');
    li.push('<li><span class="muted">逐页</span><span class="nm">' +
      res.perPage.map(function (x) { return '第 ' + x.page + ' 页 ' + x.n + ' 个'; }).join('、') + '</span></li>');
    li.push('<li><span class="muted">体积</span><span class="nm">' + PT.fmtSize(res.inputBytes) + ' → ' +
      PT.fmtSize(res.outputBytes) + '（回收 ' + res.purged + ' 个对象）· 仍是 ' + res.pages + ' 页 · 正文一个字没改</span></li>');
    li.push('<li class="wrp"><span class="ok">产物自查</span><span class="nm wt">把产物重新打开读了一遍：' +
      res.check.pages + ' 页、控件 ' + res.check.widgetsLeft + ' 个、AcroForm ' +
      (res.check.acroForm ? '还在' : '已删') + '</span></li>');
    $('#formOut').innerHTML = li.join('');
    $('#formSum').textContent = '压平了 ' + res.drawn + ' 个控件 · 仍是 ' + res.pages + ' 页 · 版式没动';
  }

  function paintFormOut(res, out) {
    var li = [];
    res.rows.forEach(function (r) {
      li.push('<li><span class="ok">已写入</span><span class="nm">' + (r.page ? '第 ' + r.page + ' 页 · ' : '') +
        PT.escapeHtml(r.name) + '：' + PT.escapeHtml(r.from || '（空）') + ' → ' + PT.escapeHtml(r.to) + '</span></li>');
    });
    res.rejected.forEach(function (r) {
      li.push('<li class="wrp"><span class="warn">没写</span><span class="nm wt">' + PT.escapeHtml(r.name) +
        '（想填「' + PT.escapeHtml(r.value) + '」）：' + PT.escapeHtml(r.why) + '</span></li>');
    });
    res.missing.forEach(function (n) {
      li.push('<li><span class="warn">查无此字段</span><span class="nm">' + PT.escapeHtml(n) + '</span></li>');
    });
    if (res.repaint) {
      li.push('<li class="wrp"><span class="muted">纸上重绘</span><span class="nm wt">这 ' + res.repaint +
        ' 个字段原本把值画成了图（外观流）。本工具只改值、不重画，已按 PDF 规范打上「需要重绘」标记：' +
        'Adobe Reader、浏览器、MuPDF 这类打开就是新值；只认现成外观的老工具可能仍显示旧值。</span></li>');
    }
    if (res.verify.checked) {
      li.push(res.verify.left
        ? '<li class="wrp"><span class="warn">产物自查</span><span class="nm wt">回读对不上 ' + res.verify.left + ' 个：' +
          PT.escapeHtml(res.verify.mismatch.map(function (m) { return m.name + ' 想要「' + m.want + '」读回来「' + m.got + '」'; }).join('；')) + '</span></li>'
        : '<li class="wrp"><span class="ok">产物自查</span><span class="nm wt">把新副本重新打开读了一遍，' + res.verify.n + ' 个字段回读全部对上</span></li>');
    }
    if (res.xfaDropped) {
      li.push('<li class="wrp"><span class="ok">XFA 副本</span><span class="nm wt">按勾选删掉了 ' + res.xfaDropped + ' 段动态表单数据，AcroForm 字段照常读得出</span></li>');
    }
    if (out) {
      li.push('<li class="wrp"><span class="muted">产物</span><span class="nm wt">' + PT.escapeHtml(PT.stripExt(U.form.entry.name) + '_已填表.pdf') +
        ' · ' + PT.fmtSize(res.inputBytes) + ' → ' + PT.fmtSize(res.outputBytes) + ' · 仍是 ' + res.pages + ' 页 · 版式没动</span></li>');
    }
    $('#formOut').innerHTML = li.join('');
    $('#formSum').textContent = '写了 ' + res.rows.length + ' 个字段' +
      (res.same ? ' · 另有 ' + res.same + ' 个和原来一样' : '') +
      (res.rejected.length ? ' · 拦下 ' + res.rejected.length + ' 个' : '') +
      (res.missing.length ? ' · 查无此字段 ' + res.missing.length + ' 个' : '') +
      ' · 仍是 ' + res.pages + ' 页';
    $('#btnFormExport').hidden = false;
  }

  function logFormTrail(c, res) {
    logNote(c.name, '填表', res.rows.length ? '写了 ' + res.rows.length + ' 个字段' : '一个字段也没改成',
      res.rows.map(function (r) { return (r.page ? '第' + r.page + '页 ' : '') + r.name + '：' + (r.from || '空') + '→' + r.to; }).join('；') +
      ' · ' + PT.fmtSize(res.inputBytes) + ' → ' + PT.fmtSize(res.outputBytes) + ' · 仍是 ' + res.pages + ' 页' +
      (res.repaint ? ' · ' + res.repaint + ' 个字段需阅读器重绘' : ''), 'ok');
    if (res.rejected.length) {
      logNote(c.name, '填表', '有字段被拦下', res.rejected.map(function (r) { return r.name + '：' + r.why; }).join('；'), 'warn');
    }
    if (res.verify.checked && res.verify.left) {
      logNote(c.name, '填表', '产物自查对不上', res.verify.mismatch.map(function (m) {
        return m.name + ' 想要「' + m.want + '」读回来「' + m.got + '」';
      }).join('；'), 'warn');
    }
  }

  function formCsv() {
    var c = U.form.entry, res = U.form.res;
    var changed = {};
    if (res) {
      res.rows.forEach(function (r) { changed[r.name] = r.to; });
      res.rejected.forEach(function (r) { changed[r.name] = '没写：' + r.why; });
      res.missing.forEach(function (n) { changed[n] = '查无此字段'; });
    }
    var lines = [['文件', '页码', '字段名', '类型', '现在的值', '可填的值', '本次改成', '说明'].map(csvCell).join(',')];
    U.form.groups.forEach(function (g) {
      lines.push([c.name, g.page || '', g.name, g.type, g.ft === 'Btn' ? (g.picked || '没勾') : g.vals.join('、'),
        (g.ft === 'Btn' ? g.states.concat(g.hasOff ? ['不勾/取消'] : []).join('/') :
          g.options.map(function (o) { return o.display || o.export; }).join('/')),
        changed[g.name] || '', g.lock || ''].map(csvCell).join(','));
    });
    return '\uFEFF' + lines.join('\r\n');
  }

  async function exportForm() {
    if (!U.form) return toast('先读一遍字段，再导出清单', true);
    var name = '表单字段清单_' + PT.stripExt(U.form.entry.name) + '.csv';
    try {
      var r = await PT.emitOutputs([{ name: name, data: new TextEncoder().encode(formCsv()) }], '表单字段清单');
      toast(r.kind === 'dir' ? '字段清单已保存到输出文件夹' : '字段清单已开始下载');
    } catch (e) {
      failToast(e, '导出失败');
    }
  }

  (PT.ui = PT.ui || {}).form = {
    open: openFormBox, reload: reloadForm, fill: runFillForm,
    flatten: runFlattenForm, exportCsv: exportForm
  };
})(window);
