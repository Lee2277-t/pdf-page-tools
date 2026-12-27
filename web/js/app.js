/* 界面接线：载入、面板、预览、拆分、输出 */
(function () {
  'use strict';
  var DIFF_PAGE_LABEL = PT.uiReport.DIFF_PAGE_LABEL;
  var DIFF_META_LABEL = PT.uiReport.DIFF_META_LABEL;
  var diffPxPct = PT.uiReport.diffPxPct;
  var diffPixelLine = PT.uiReport.diffPixelLine;
  var diffPageDetail = PT.uiReport.diffPageDetail;
  var diffReportCsv = PT.uiReport.diffReportCsv;
  var csvCell = PT.uiReport.csvCell;
  var validationCsv = PT.uiReport.validationCsv;

  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return [].slice.call((r || document).querySelectorAll(s)); };

  var state = {
    files: [], cur: -1, sel: [],          // sel: 选择顺序的页码/序号
    busy: false, lastOutputs: null, zipBase: '拆分结果'
  };
  /* 按需面板（附件 / 水印 / 页码 / 转方向 / 拼图 / 表单）各自的「上次读到的是哪份」：
     这些面板的代码在 web/js/ui-*.js，点开才加载。状态放在这个共享对象上，
     首屏只负责换文件时把它们收起来，和模块读写的是同一个值。 */
  var UISTATE = { att: null, mark: null, pn: null, rot: null, nup: null, form: null, wmImage: null };

  var lastEmitMsg = '';
  var lastManifest = null;

  var MODES = {
    pdf: [
      ['every_one', '每页一个文件（最常用）'],
      ['fixed', '每隔几页一个文件'],
      ['ranges', '按页码范围拆'],
      ['at_pages', '在指定页前断开'],
      ['odd_even', '奇数页、偶数页各一个文件'],
      ['bookmark', '按 PDF 目录 / 书签拆'],
      ['keyword', '把含关键词的页单独拆出'],
      ['size', '按文件大小拆'],
      ['selected', '只拆我勾选的页']
    ],
    docx: [
      ['rendered_page', '尽量按页拆（只能估算）'],
      ['exact_page', '用本机 Word 精确按页（桌面版）'],
      ['manual_break', '按手动分页的位置拆'],
      ['heading', '按标题拆（最稳，推荐）'],
      ['section', '按分节拆（高级）'],
      ['fixed', '每隔几页一个文件'],
      ['ranges', '按页码范围拆'],
      ['every_n_blocks', '每隔几段一个文件'],
      ['every_block', '每段一个文件'],
      ['selected', '只拆我勾选的段落']
    ],
    pptx: [
      ['every_one', '每页幻灯片一个文件（最常用）'],
      ['fixed', '每隔几页一个文件'],
      ['section', '按章节拆（每节一个文件）'],
      ['ranges', '按页码范围拆'],
      ['odd_even', '奇数页、偶数页各一个文件'],
      ['selected', '只拆我勾选的幻灯片']
    ]
  };

  /* ---------------- 基础工具 ---------------- */
  var toastEl = null, toastTimer = 0;
  function toast(msg, isErr) {
    if (!toastEl || !toastEl.isConnected) {
      toastEl = document.createElement('div');
      document.body.appendChild(toastEl);
    }
    toastEl.className = 'toast' + (isErr ? ' err' : '');
    toastEl.textContent = msg;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.hidden = true; }, isErr ? 7000 : 3600);
  }
  function failToast(e, what) { toast(what + '：' + ((e && e.message) || String(e)), true); }

  /* 页码语法会静默丢掉越界页；一个都没选中时报错，不能当成「整份」 */
  function pageList(txt, total) {
    var list = PT.parsePageSpec(txt, total);
    if (!list.length) throw new Error('页码「' + txt + '」在这 ' + total + ' 页里一页都没选中，八成是填超出了');
    return list;
  }

  function setStatus(t) { $('#status').textContent = t || ''; }
  function setBar(p) { $('#barFill').style.width = Math.max(0, Math.min(100, p)) + '%'; }
  function ext(name) { var m = /\.([A-Za-z0-9]+)$/.exec(name || ''); return m ? m[1].toLowerCase() : ''; }
  function kindOf(name) {
    var e = ext(name);
    if (e === 'pdf') return 'pdf';
    if (e === 'docx') return 'docx';
    if (e === 'pptx' || e === 'ppsx') return 'pptx';
    if (e === 'doc' || e === 'ppt' || e === 'pps' || e === 'docm' || e === 'pptm') return 'old';
    return 'other';
  }
  function readBuf(file) {
    return new Promise(function (res, rej) {
      var r = new FileReader();
      r.onload = function () { res(r.result); };
      r.onerror = function () { rej(new Error('读取文件失败：' + file.name)); };
      r.readAsArrayBuffer(file);
    });
  }
  function cur() { return state.files[state.cur] || null; }
  function curKind() { var c = cur(); return c ? c.kind : null; }
  function fileById(id) {
    for (var i = 0; i < state.files.length; i++) if (state.files[i].id === id) return state.files[i];
    return null;
  }

  /* ---------------- 操作留痕 ----------------
     面板上说过的一次性提示（读不出的页、修过的结构、预警）换个文件就看不到了，
     所以每做一件事往这里记一条，能看也能导成 CSV 归档。只记动作和结果，不记正文。 */
  var audit = { rows: [], dropped: 0 };
  var AUDIT_MAX = 400;

  function nowText() {
    var d = new Date(), p = function (x) { return (x < 10 ? '0' : '') + x; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
      p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function logNote(file, action, result, detail, tone) {
    if (!action) return;
    audit.rows.push({
      at: nowText(), file: String(file || '（没选中文件）'), action: action,
      result: result || '', detail: detail == null ? '' : String(detail), tone: tone || 'muted'
    });
    while (audit.rows.length > AUDIT_MAX) { audit.rows.shift(); audit.dropped++; }
    paintLog();
  }

  /* 按文件归组，组内保持发生顺序；文件切换回来时不新开一组 */
  function logGroups() {
    var order = [], map = {};
    audit.rows.forEach(function (r) {
      if (!map[r.file]) { map[r.file] = []; order.push(r.file); }
      map[r.file].push(r);
    });
    return order.map(function (f) { return { file: f, rows: map[f] }; });
  }

  function paintLog() {
    var btn = $('#btnLog');
    if (!btn) return;
    var n = audit.rows.length;
    btn.hidden = !n;
    btn.textContent = '操作留痕（' + n + ' 条）';
    if ($('#logBox').hidden) return;
    var groups = logGroups();
    $('#logSum').innerHTML = '<span class="muted">' + groups.length + ' 份文件 · ' + n + ' 条' +
      (audit.dropped ? '（更早 ' + audit.dropped + ' 条已滚掉，导出表只含最近 ' + AUDIT_MAX + ' 条）' : '') + '</span>';
    var html = '';
    groups.forEach(function (g) {
      html += '<li class="grp"><b>' + PT.escapeHtml(g.file) + '</b><span class="muted">' + g.rows.length + ' 条</span></li>';
      g.rows.forEach(function (r) {
        html += '<li><span class="' + r.tone + '">' + PT.escapeHtml(r.action) + '：</span>' +
          '<span class="rc">' + PT.escapeHtml(r.result) + (r.detail ? ' <span class="muted">· ' + PT.escapeHtml(r.detail) + '</span>' : '') + '</span>' +
          '<span class="muted t">' + PT.escapeHtml(r.at.slice(11)) + '</span></li>';
      });
    });
    $('#logList').innerHTML = html;
  }

  function logCsv() {
    var lines = [['时间', '文件', '操作', '结果', '详情'].map(csvCell).join(',')];
    audit.rows.forEach(function (r) {
      lines.push([r.at, r.file, r.action, r.result, r.detail].map(csvCell).join(','));
    });
    if (audit.dropped) {
      lines.push(['', '', '说明', '有缺口',
        '界面只保留最近 ' + AUDIT_MAX + ' 条，更早的 ' + audit.dropped + ' 条不在表里'].map(csvCell).join(','));
    }
    return '\uFEFF' + lines.join('\r\n');
  }

  async function exportLog() {
    if (!audit.rows.length) return toast('还没有任何操作记录', true);
    var d = new Date(), p = function (x) { return (x < 10 ? '0' : '') + x; };
    var name = '操作留痕_' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + '.csv';
    try {
      PT.io.useDir = outMode() === 'dir';
      var res = await PT.emitOutputs([{ name: name, data: new TextEncoder().encode(logCsv()) }], '操作留痕');
      toast(res.kind === 'dir' ? '留痕表已存到输出文件夹' : '留痕表已开始下载');
    } catch (e) {
      failToast(e, '导出失败');
    }
  }

  /* ---------------- 载入文件 ---------------- */
  async function addFiles(list) {
    var arr = [].slice.call(list || []);
    if (!arr.length) return;
    var added = 0;
    for (var i = 0; i < arr.length; i++) {
      var f = arr[i];
      var k = kindOf(f.name);
      if (k === 'other') continue;
      if (state.files.some(function (x) { return x.file === f; })) continue;
      var entry = {
        id: 'f' + Math.random().toString(36).slice(2, 8),
        file: f, name: f.name, kind: k, size: f.size,
        info: null, err: null, buf: null,
        sel: []
      };
      if (k === 'old') entry.err = '旧版 .' + ext(f.name) + ' 不支持，请先在 Office 里另存为 .' + (ext(f.name)[0] === 'd' ? 'docx' : 'pptx');
      if (entry.err) logNote(entry.name, '载入', '没收这个文件', entry.err, 'warn');
      state.files.push(entry);
      added++;
    }
    renderFileList();
    if (added) {
      if (currentTab() === 'merge' && !$('#workbench').hidden) { renderMergeList(); return; }
      var firstNew = state.files.findIndex(function (x) { return !x.info && !x.err; });
      if (state.cur < 0 || !cur() || cur().err) await selectFile(firstNew >= 0 ? firstNew : state.files.length - 1);
      else if (state.cur >= 0) await selectFile(state.cur);
    }
    if (!added && arr.length) toast('没有可处理的新文件（支持 PDF、Word .docx、PPT .pptx）', true);
  }

  async function selectFile(idx) {
    if (idx < 0 || idx >= state.files.length) return;
    state.cur = idx;
    state.sel = state.files[idx].sel || [];
    renderFileList();
    $('#workbench').hidden = false;
    await ensureInfo(state.files[idx]);
    switchTab(currentTab());
  }

  /* ---------------- 有打开密码的 PDF：在本机解开再处理 ---------------- */

  function askPassword(name, wrong) {
    return new Promise(function (resolve) {
      var dlg = $('#pwDlg');
      if (!dlg || typeof dlg.showModal !== 'function') {
        var v = window.prompt('「' + name + '」有打开密码，请输入：', '');
        resolve(v == null ? null : v);
        return;
      }
      $('#pwFileName').textContent = name;
      $('#pwInput').value = '';
      $('#pwErr').hidden = !wrong;
      dlg.returnValue = '';
      dlg.onclose = function () {
        var val = dlg.returnValue === 'ok' ? $('#pwInput').value : null;
        dlg.onclose = null;
        resolve(val);
      };
      dlg.showModal();
      setTimeout(function () { $('#pwInput').focus(); }, 30);
    });
  }

  /* 空密码先试一次（很多「只设了限制」的文件能直接打开），不行再问人 */
  async function unlockPdf(entry) {
    if (!PT.crypt || !PT.crypt.maybeEncrypted(entry.buf)) return { bytes: entry.buf, info: { encrypted: false } };
    var pw = '', wrong = false;
    for (;;) {
      try {
        return await PT.crypt.prepare(entry.buf, pw);
      } catch (e) {
        if (!e || e.code !== 'BAD_PASSWORD') throw e;
        pw = await askPassword(entry.name, wrong);
        if (pw === null) throw new Error('这份 PDF 需要打开密码，已跳过');
        wrong = true;
      }
    }
  }

  /* pdf.js 出缩略图、pdf-lib 做拆分，两道都过了才算这份 PDF 能处理 */
  async function openPdf(buf) {
    var doc = await PT.pdfjs.open(buf.slice(0));
    var probe = await PT.pdf.load(buf.slice(0));
    if (probe.isEncrypted) throw new Error('这份 PDF 的密码没能解开，暂时处理不了');
    return doc;
  }

  function ensureInfo(entry) {
    if (entry.info || entry.err) return Promise.resolve();
    if (entry._infoP) return entry._infoP;
    entry._infoP = (async function () {
      setStatus('正在读取 ' + entry.name + ' …');
      /* 引擎按需加载：第一次真的要读文件时才把 pdf.js / pdf-lib / 对应格式的引擎取下来。
         状态行先亮出来，用户看到的是「正在读取」，不会以为点了没反应。 */
      if (PT.ensureFor) await PT.ensureFor(entry.kind || 'pdf');
      try {
        if (entry.kind === 'pdf') {
          entry.buf = await readBuf(entry.file);
          var opened = await unlockPdf(entry);
          entry.buf = opened.bytes;
          var doc = null;
          try {
            doc = await openPdf(entry.buf);
          } catch (e) {
            /* 打不开多半是结构坏了：全文件扫一遍重建交叉引用表，再试一次 */
            var fixed = await PT.crypt.repair(entry.buf);
            if (!fixed.info.repaired) throw e;
            entry.buf = fixed.bytes;
            entry.fix = fixed.info;
            /* 尾部被截断时密码字典会跟着丢，重建后可能才看出来它带密码 */
            var re = await unlockPdf(entry);
            entry.buf = re.bytes;
            doc = await openPdf(entry.buf);
          }
          var outline = [];
          try { outline = await PT.pdfjs.outline(doc); } catch (e) { outline = []; }
          /* 附件清单只走名字树、不解内容：先把「有几个」摆到文件信息里，点开面板才解 */
          var atts = null, attsErr = null;
          try { atts = await PT.pdf.attachments(entry.buf, { listOnly: true }); }
          catch (e) { attsErr = (e && e.message) || String(e); }
          entry.info = {
            count: doc.numPages,
            outline: outline,
            crypt: opened.info && opened.info.encrypted
              ? { bits: opened.info.bits, r: opened.info.r, owner: opened.info.owner }
              : null,
            fixed: entry.fix || null,
            atts: atts,
            attsErr: attsErr
          };
          entry.pdfDoc = doc;
          if (entry.fix) {
            logNote(entry.name, '自动修复', '修好了才读得动',
              entry.fix.flatPages ? '页序按对象号重排，个别页可能和原来的目录顺序不同' : '重建了交叉引用表和文件目录', 'warn');
          }
          if (entry.info.crypt) {
            logNote(entry.name, '解锁', '已在本机解开', entry.info.crypt.owner ? '用的是管理密码' : '用的是打开密码', 'muted');
          }
          // 共用资源分析只用来预警：慢一点也要先把文件打开，算完再补一行提示
          PT.pdf.analyzeShared(entry.buf.slice(0), { maxPages: 300 }).then(function (sh) {
            entry.info.shared = sh;
            renderDocInfo();
            var w = sharedPlain(sh);
            if (w) logNote(entry.name, '共用资源预警', '拆分会变大', w, 'warn');
          }).catch(function () { /* 预警失败不影响任何功能 */ });
        } else if (entry.kind === 'docx') {
          entry.buf = await readBuf(entry.file);
          entry.info = await PT.docx.inspect(entry.buf);
        } else if (entry.kind === 'pptx') {
          entry.buf = await readBuf(entry.file);
          entry.info = await PT.pptx.inspect(entry.buf);
        }
        if (entry.info) logNote(entry.name, '载入', '读到了', fileMeta(entry), 'ok');
      } catch (e) {
        entry.err = (e && e.message) || String(e);
        if (e && e.name === 'PasswordException') entry.err = '这份 PDF 有打开密码，但没能解开。请确认密码是否正确。';
        logNote(entry.name, '载入', '读不了', entry.err, 'warn');
      }
      setStatus('');
      renderFileList();
    })();
    return entry._infoP;
  }

  function fileMeta(entry) {
    if (entry.err) return entry.err;
    if (!entry.info) return entry._infoP ? '读取中…' : '待读取';
    if (entry.kind === 'pdf') return entry.info.count + ' 页';
    if (entry.kind === 'pptx') return entry.info.count + ' 页幻灯片';
    var i = entry.info;
    return '约 ' + i.pageCount + ' 页 · ' + i.blockCount + ' 段';
  }

  function renderFileList() {
    var ul = $('#fileList');
    ul.innerHTML = '';
    document.body.classList.toggle('has-files', state.files.length > 0);
    $('#fileCount').textContent = state.files.length;
    $('#btnClear').disabled = state.files.length === 0;
    $('#filesEmpty').hidden = state.files.length > 0;
    state.files.forEach(function (f, i) {
      var li = document.createElement('li');
      if (i === state.cur) li.className = 'cur';
      var cls = f.err ? 'err' : (f.kind === 'old' ? 'err' : f.kind);
      var label = f.err ? '出错' : ({ pdf: 'PDF', docx: 'Word', pptx: 'PPT', old: '旧版' }[f.kind] || '?');
      li.innerHTML =
        '<span class="badge ' + cls + '">' + label + '</span>' +
        '<span class="fi-name" title="' + PT.escapeHtml(f.name) + '">' + PT.escapeHtml(f.name) + '</span>' +
        '<span class="fi-meta">' + PT.escapeHtml(fileMeta(f)) + ' · ' + PT.fmtSize(f.size) + '</span>' +
        '<span class="fi-btns">' +
          '<button data-act="up" title="上移">↑</button>' +
          '<button data-act="down" title="下移">↓</button>' +
          '<button data-act="del" title="移除">✕</button>' +
        '</span>';
      li.addEventListener('click', function (e) {
        var act = e.target.getAttribute && e.target.getAttribute('data-act');
        if (act === 'del') { removeFileAt(i); return; }
        if (act === 'up' && i > 0) { swapFiles(i, i - 1); return; }
        if (act === 'down' && i < state.files.length - 1) { swapFiles(i, i + 1); return; }
        selectFile(i);
      });
      ul.appendChild(li);
    });
    if (currentTab() === 'merge') renderMergeList();
    if (currentTab() === 'arrange') refreshOrgInsertSelect(cur());
    if (currentTab() === 'diff') prepareDiff();
  }

  function swapFiles(a, b) {
    var t = state.files[a]; state.files[a] = state.files[b]; state.files[b] = t;
    if (state.cur === a) state.cur = b; else if (state.cur === b) state.cur = a;
    renderFileList();
  }

  function removeFileAt(index) {
    if (index < 0 || index >= state.files.length) return;
    var removedId = state.files[index].id;
    state.files.splice(index, 1);
    // 其他文件整理列表里插了它的页，一并清掉
    var dropped = 0;
    state.files.forEach(function (f) {
      if (!f.org) return;
      var before = f.org.items.length;
      f.org.items = f.org.items.filter(function (it) { return it.file !== removedId; });
      var after = f.org.items.length;
      if (after < before) {
        dropped += before - after;
        f.org.selIdx = f.org.selIdx.filter(function (i) { return i < after; });
      }
    });
    if (dropped) {
      toast('有一份整理列表里插了这份文件的 ' + dropped + ' 页，已一起去掉', true);
      if (currentTab() === 'arrange') renderOrg();
    }
    if (index < state.cur) state.cur--;
    else if (index === state.cur) {
      if (!state.files.length) {
        state.cur = -1; state.sel = [];
        $('#workbench').hidden = true;
        $('#filesSection').hidden = false;
        $('#preview').innerHTML = '';
        $('#docInfo').innerHTML = '';
      } else {
        state.cur = Math.min(index, state.files.length - 1);
        state.sel = state.files[state.cur].sel || [];
        ensureInfo(state.files[state.cur]).then(function () {
          if (currentTab() === 'split') { refreshModeSelect(); renderDocInfo(); renderPreview(); }
          else if (currentTab() === 'arrange') renderOrg();
        });
        if (currentTab() === 'split') { refreshModeSelect(); renderDocInfo(); renderPreview(); }
        else if (currentTab() === 'arrange') renderOrg();
      }
    }
    renderFileList();
  }

  function mergePdfs() {
    return state.files.filter(function (f) { return f.kind === 'pdf' && !f.err; });
  }

  function renderMergeList() {
    var box = $('#mergeList');
    if (!box) return;
    var pdfs = mergePdfs();
    box.innerHTML = '';
    $('#mergeEmpty').hidden = pdfs.length > 0;
    var bad = state.files.filter(function (f) { return f.kind === 'pdf' && f.err; });
    var badEl = $('#mergeBad');
    badEl.hidden = !bad.length;
    if (bad.length) {
      badEl.textContent = '这些 PDF 读不了，已跳过：' + bad.map(function (f) { return f.name; }).join('、');
    }
    pdfs.forEach(function (f, i) {
      var row = document.createElement('div');
      row.className = 'mfile';
      row.innerHTML =
        '<span class="mnum">' + (i + 1) + '</span>' +
        '<span class="mname" title="' + PT.escapeHtml(f.name) + '">' + PT.escapeHtml(f.name) + '</span>' +
        '<span class="mmeta">' + PT.escapeHtml(fileMeta(f)) + '</span>' +
        '<span class="mrange"></span>' +
        '<span class="mbtns">' +
          '<button data-mact="up" title="上移"' + (i === 0 ? ' disabled' : '') + '>↑</button>' +
          '<button data-mact="down" title="下移"' + (i === pdfs.length - 1 ? ' disabled' : '') + '>↓</button>' +
          '<button data-mact="del" title="不参与合并">✕</button>' +
        '</span>';
      var rangeInput = document.createElement('input');
      rangeInput.type = 'text';
      rangeInput.className = 'minput';
      rangeInput.placeholder = '全部页，如 1-5,9,z';
      rangeInput.title = '只取这个文件的哪些页，留空 = 整份都要；支持 1-5 / 7-3 / z / r1 / x3';
      rangeInput.value = f.mergeRange || '';
      rangeInput.addEventListener('input', function () { f.mergeRange = rangeInput.value; });
      rangeInput.addEventListener('click', function (e) { e.stopPropagation(); });
      row.querySelector('.mrange').appendChild(rangeInput);
      row.addEventListener('click', function (e) {
        var act = e.target.getAttribute && e.target.getAttribute('data-mact');
        if (act === 'up') movePdf(f, -1);
        else if (act === 'down') movePdf(f, 1);
        else if (act === 'del') removeFileAt(state.files.indexOf(f));
      });
      box.appendChild(row);
    });
    var loading = pdfs.filter(function (f) { return !f.info && !f.err && f._infoP; }).length;
    pdfs.forEach(function (f) {
      if (loading >= 3 || f.info || f.err || f._infoP) return;
      ensureInfo(f);
      loading++;
    });
  }

  function movePdf(entry, dir) {
    var from = state.files.indexOf(entry);
    if (from < 0) return;
    var slots = [];
    state.files.forEach(function (f, i) { if (f.kind === 'pdf' && !f.err) slots.push(i); });
    var to = slots[slots.indexOf(from) + dir];
    if (to == null) return;
    state.files[from] = state.files[to];
    state.files[to] = entry;
    if (state.cur === from) state.cur = to; else if (state.cur === to) state.cur = from;
    renderFileList();
  }

  /* ---------------- 页面整理：拖拽调序 / 多选 / 撤销 ---------------- */
  var orgObserver = null, orgDragFrom = null, orgDropIdx = null;

  function orgLike(kind) { return kind === 'pdf' || kind === 'pptx'; }

  function ensureOrg(entry) {
    if (entry.org) return entry.org;
    var n = entry.info ? entry.info.count : 0;
    var items = [];
    for (var i = 1; i <= n; i++) items.push({ src: i, rot: null });
    entry.org = { items: items, selIdx: [], undo: [], redo: [], anchor: null, blanks: {} };
    return entry.org;
  }

  function orgSnapshot(entry) {
    var org = entry.org;
    org.undo.push(JSON.stringify(org.items));
    if (org.undo.length > 60) org.undo.shift();
    org.redo.length = 0;
  }

  function orgSelected(entry) {
    return entry.org.selIdx.slice().sort(function (a, b) { return a - b; });
  }

  function orgCountText(c) {
    var el = $('#orgCount');
    if (!el || !c || !c.org) return;
    var n = c.org.selIdx.length;
    el.textContent = '共 ' + c.org.items.length + ' 页' + (n ? ' · 已选 ' + n + ' 页' : ' · 点一下选中，按住 Ctrl 可多选');
  }

  function paintOrgSel() {
    var c = cur();
    if (!c || !c.org) return;
    $$('#orgGrid .orgcard').forEach(function (card) {
      var idx = parseInt(card.getAttribute('data-idx'), 10);
      card.classList.toggle('sel', c.org.selIdx.indexOf(idx) >= 0);
    });
    orgCountText(c);
    syncCropInputs();
  }

  function orgSelectAll() {
    var c = cur(); if (!c || !c.org) return;
    c.org.selIdx = c.org.items.map(function (_, i) { return i; });
    paintOrgSel();
  }

  function renderOrg() {
    var box = $('#orgGrid');
    if (!box) return;
    var c = cur();
    if (orgObserver) { orgObserver.disconnect(); orgObserver = null; }
    box.innerHTML = '';
    orgDragFrom = null; orgDropIdx = null;
    var isPdf = !!(c && c.kind === 'pdf');
    var isPpt = !!(c && c.kind === 'pptx');
    $('#orgToolsPdf').hidden = !isPdf;
    $('#orgToolsCrop').hidden = !isPdf;
    $('#orgToolsAll').hidden = !(isPdf || isPpt);
    $('#btnOrgFindBlank').hidden = !isPdf;
    $('#orgToolsInsert').hidden = !(isPdf || isPpt);
    if (isPdf || isPpt) refreshOrgInsertSelect(c);
    $('#orgWho').textContent = c ? ('正在整理：' + c.name) : '';
    var tip = $('#orgCount');
    if (!c) { tip.textContent = ''; return; }
    if (c.err) { tip.textContent = ''; box.innerHTML = '<p class="muted">' + PT.escapeHtml(c.err) + '</p>'; return; }
    if (!c.info) { tip.textContent = '正在读取…'; return; }
    if (!orgLike(c.kind)) {
      tip.textContent = '';
      box.innerHTML = '<p class="muted">页面整理只对 PDF 和 PPT 有用。Word 文件请在「拆分」页选「按标题拆」，那样更稳。</p>';
      return;
    }
    var org = ensureOrg(c);
    orgCountText(c);
    box.className = 'preview org' + (isPpt ? ' list' : '');
    var st = box.scrollTop;

    if (isPdf) {
      orgObserver = new IntersectionObserver(function (ents) {
        ents.forEach(function (en) {
          if (!en.isIntersecting) return;
          var card = en.target;
          orgObserver.unobserve(card);
          var it = org.items[parseInt(card.getAttribute('data-idx'), 10)];
          if (!it || it.blank) return;
          var doc = orgDocOf(c, it);
          var cv = card.querySelector('canvas');
          if (cv && doc) PT.pdfjs.renderToCanvas(doc, it.src, cv, 150)
            .then(function (info) { paintCropMark(card, cv, it, info); })
            .catch(function () {});
        });
      }, { root: box, rootMargin: '300px' });
    }

    org.items.forEach(function (it, i) { box.appendChild(orgCard(c, it, i)); });
    box.scrollTop = st;
  }

  function orgCard(c, it, i) {
    var org = c.org;
    var card = document.createElement('div');
    var sel = org.selIdx.indexOf(i) >= 0;
    var isPdf = c.kind === 'pdf';
    card.className = (isPdf ? 'thumb orgcard' : 'prow orgcard') + (sel ? ' sel' : '');
    card.setAttribute('data-idx', i);
    card.draggable = true;
    if (isPdf) {
      var badge = '';
      if (it.blank) badge = '<span class="rotbadge">空</span>';
      else if (it.rot) badge = '<span class="rotbadge">' + it.rot + '°</span>';
      var cap = it.blank ? '空白页'
        : it.file != null ? ('来自《' + PT.escapeHtml(PT.shortTitle((fileById(it.file) || {}).name || '?', 10)) + '》第 ' + it.src + ' 页')
        : '原第 ' + it.src + ' 页';
      card.innerHTML = '<span class="pos">' + (i + 1) + '</span>' +
        (it.blank ? '<div class="blankbox"></div>' : '<canvas></canvas>') +
        '<div class="cap">' + cap + '</div>' + badge;
      if (orgObserver) orgObserver.observe(card);
    } else {
      var slInfo = it.file != null ? fileById(it.file) : c;
      var sl = (slInfo && slInfo.info && slInfo.info.slides[it.src - 1]) || {};
      var capP = it.file != null
        ? '来自《' + PT.escapeHtml(PT.shortTitle((slInfo || {}).name || '?', 10)) + '》第 ' + it.src + ' 页'
        : '原第 ' + it.src + ' 页';
      card.innerHTML = '<span class="pos">' + (i + 1) + '</span>' +
        '<span class="pg">' + capP + '</span>' +
        '<span class="tx">' + PT.escapeHtml(sl.title || '(无标题)') + '</span>';
    }
    card.addEventListener('click', function (e) {
      var org2 = ensureOrg(c), idx = parseInt(card.getAttribute('data-idx'), 10);
      if (e.shiftKey && org2.anchor != null) {
        var lo = Math.min(org2.anchor, idx), hi = Math.max(org2.anchor, idx), list = [];
        for (var k = lo; k <= hi; k++) list.push(k);
        org2.selIdx = list;
      } else if (e.ctrlKey || e.metaKey) {
        var p = org2.selIdx.indexOf(idx);
        if (p >= 0) org2.selIdx.splice(p, 1); else org2.selIdx.push(idx);
        org2.anchor = idx;
      } else {
        org2.selIdx = [idx];
        org2.anchor = idx;
      }
      paintOrgSel();
    });
    card.addEventListener('dragstart', function (e) {
      var org2 = ensureOrg(c), idx = parseInt(card.getAttribute('data-idx'), 10);
      if (org2.selIdx.indexOf(idx) < 0) { org2.selIdx = [idx]; org2.anchor = idx; paintOrgSel(); }
      orgDragFrom = org2.selIdx.slice().sort(function (a, b) { return a - b; });
      orgDropIdx = null;
      try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(idx)); } catch (_) {}
    });
    card.addEventListener('dragover', function (e) {
      if (!orgDragFrom) return;
      e.preventDefault();
      try { e.dataTransfer.dropEffect = 'move'; } catch (_) {}
      var r = card.getBoundingClientRect();
      var after = (e.clientX - r.left) > r.width / 2;
      orgDropIdx = parseInt(card.getAttribute('data-idx'), 10) + (after ? 1 : 0);
      clearDropMark();
      card.classList.add(after ? 'ins-r' : 'ins-l');
    });
    card.addEventListener('drop', function (e) { e.preventDefault(); e.stopPropagation(); doOrgDrop(); });
    card.addEventListener('dragend', function () { clearDropMark(); orgDragFrom = null; orgDropIdx = null; });
    return card;
  }

  function clearDropMark() {
    $$('#orgGrid .ins-l, #orgGrid .ins-r').forEach(function (el) { el.classList.remove('ins-l', 'ins-r'); });
  }

  function doOrgDrop() {
    var c = cur();
    if (!c || !c.org || !orgDragFrom) { clearDropMark(); return; }
    var org = c.org;
    var froms = orgDragFrom.slice();
    var at = orgDropIdx == null ? org.items.length : orgDropIdx;
    var moving = froms.map(function (i) { return org.items[i]; }).filter(Boolean);
    if (!moving.length) { clearDropMark(); orgDragFrom = null; return; }
    var before = froms.filter(function (i) { return i < at; }).length;
    var rest = org.items.filter(function (_, i) { return froms.indexOf(i) < 0; });
    var pos = Math.max(0, Math.min(rest.length, at - before));
    // 落点就在原位时不算改动
    var same = froms.length === moving.length && froms.every(function (v, k) { return v === pos + k; });
    clearDropMark(); orgDragFrom = null; orgDropIdx = null;
    if (same) { paintOrgSel(); return; }
    orgSnapshot(c);
    org.items = rest.slice(0, pos).concat(moving, rest.slice(pos));
    org.selIdx = [];
    for (var k = 0; k < moving.length; k++) org.selIdx.push(pos + k);
    org.anchor = pos;
    renderOrg();
  }

  function orgMoveSel(dir) {
    var c = cur(); if (!c || !c.org) return;
    var org = c.org, s = orgSelected(c);
    if (!s.length) return toast('先点一下要挪的页（按住 Ctrl 可以选多个）', true);
    if (dir < 0 && s[0] === 0) return;
    if (dir > 0 && s[s.length - 1] === org.items.length - 1) return;
    var objs = s.map(function (i) { return org.items[i]; });
    orgSnapshot(c);
    var k, i;
    // 选中页相邻时，前一个换位后会把刚换过来的页顶到下一格，必须按方向顺序逐个换
    if (dir < 0) {
      for (k = 0; k < s.length; k++) {
        i = s[k];
        var t = org.items[i - 1]; org.items[i - 1] = org.items[i]; org.items[i] = t;
      }
    } else {
      for (k = s.length - 1; k >= 0; k--) {
        i = s[k];
        var t2 = org.items[i + 1]; org.items[i + 1] = org.items[i]; org.items[i] = t2;
      }
    }
    org.selIdx = objs.map(function (o) { return org.items.indexOf(o); });
    renderOrg();
  }

  function orgDelSel() {
    var c = cur(); if (!c || !c.org) return;
    var s = orgSelected(c), org = c.org;
    if (!s.length) return toast('先选中要删的页', true);
    if (s.length >= org.items.length) return toast('不能把所有页都删掉，至少留一页', true);
    orgSnapshot(c);
    org.items = org.items.filter(function (_, i) { return s.indexOf(i) < 0; });
    org.selIdx = [];
    renderOrg();
  }

  function orgDupSel() {
    var c = cur(); if (!c || !c.org) return;
    if (!orgLike(c.kind)) return toast('页面整理只对 PDF 和 PPT 有用', true);
    var s = orgSelected(c), org = c.org;
    if (!s.length) return toast('先选中要复制的页', true);
    orgSnapshot(c);
    var news = [];
    for (var k = s.length - 1; k >= 0; k--) {
      var i = s[k];
      org.items.splice(i + 1, 0, JSON.parse(JSON.stringify(org.items[i])));
      news.unshift(i + 1);
    }
    org.selIdx = news;
    renderOrg();
  }

  function orgRotSel(delta) {
    var c = cur(); if (!c || !c.org) return;
    var s = orgSelected(c);
    if (!s.length) return toast('先选中要转的页', true);
    orgSnapshot(c);
    s.forEach(function (i) {
      var it = c.org.items[i];
      if (it.blank) return;
      it.rot = ((((it.rot || 0) + delta) % 360) + 360) % 360;
    });
    renderOrg();
  }

  /* ---------- 裁掉页边空白：只写 CropBox，界面上按毫米，内部存磅 ---------- */

  var MM2PT = 72 / 25.4;

  /* 留白是按缩略图那个方向量的；页面在整理器里又被转过 deg 度，
     生成时要把这组数一起转过去，才对得上最后打印出来的方向。 */
  function rotMargins(m, deg) {
    var n = { l: m.l, t: m.t, r: m.r, b: m.b };
    var k = ((((deg || 0) % 360) + 360) % 360) / 90;
    for (var i = 0; i < k; i++) n = { l: n.b, t: n.l, r: n.t, b: n.r };
    return n;
  }

  function cropTargets() {
    var c = cur(); if (!c || !c.org) return null;
    var s = orgSelected(c).filter(function (i) { return !c.org.items[i].blank; });
    if (!s.length) { toast('先选中要裁的页', true); return null; }
    return { c: c, s: s };
  }

  function orgCropApply() {
    var q = cropTargets(); if (!q) return;
    var v = function (id) { var x = parseFloat($(id).value); return isFinite(x) && x > 0 ? x : 0; };
    var mm = { l: v('#cropL'), t: v('#cropT'), r: v('#cropR'), b: v('#cropB') };
    if (!mm.l && !mm.t && !mm.r && !mm.b) return toast('先填一个大于 0 的数', true);
    var pt = { l: mm.l * MM2PT, t: mm.t * MM2PT, r: mm.r * MM2PT, b: mm.b * MM2PT };
    orgSnapshot(q.c);
    q.s.forEach(function (i) { q.c.org.items[i].crop = pt; });
    renderOrg();
    toast('已给 ' + q.s.length + ' 页设好裁剪，点「生成新文件」才真正裁');
  }

  async function orgCropAuto() {
    var q = cropTargets(); if (!q) return;
    var c = q.c;
    setStatus('正在找页面边界…');
    try {
      var done = 0, skipped = 0;
      orgSnapshot(c);
      for (var k = 0; k < q.s.length; k++) {
        PT.checkCancel();
        var it = c.org.items[q.s[k]];
        var m = await PT.pdfjs.inkMargins(orgDocOf(c, it), it.src, 800, 3);
        // 整页空白没法裁；内容顶到页边也别裁（生成时会被「裁过头」拦下，不如这里就跳过）
        if (!m || (m.dw - m.l - m.r) < 12 || (m.dh - m.t - m.b) < 12) { it.crop = null; skipped++; continue; }
        it.crop = { l: m.l, t: m.t, r: m.r, b: m.b };
        done++;
        setBar(((k + 1) / q.s.length) * 100);
      }
      renderOrg();
      toast('已按内容边界设好 ' + done + ' 页' + (skipped ? '，' + skipped + ' 页没法裁（空白页，或内容顶到了页边）' : '') + '，点「生成新文件」才真正裁');
    } catch (e) {
      if (!(e && e.cancelled)) toast('找边界失败：' + ((e && e.message) || e), true);
    } finally {
      setStatus(''); setBar(0);
    }
  }

  function orgCropClear() {
    var q = cropTargets(); if (!q) return;
    var had = q.s.filter(function (i) { return !!q.c.org.items[i].crop; }).length;
    if (!had) return toast('选中的页没有设过裁剪');
    orgSnapshot(q.c);
    q.s.forEach(function (i) { q.c.org.items[i].crop = null; });
    renderOrg();
    toast('已取消 ' + had + ' 页的裁剪');
  }

  /* 选中变化时，把第一页的裁剪值回填到输入框，省得反复量 */
  function syncCropInputs() {
    var box = $('#cropT'); if (!box) return;
    var c = cur();
    if (!c || !c.org) return;
    var s = orgSelected(c).filter(function (i) { return !c.org.items[i].blank; });
    if (!s.length) return;
    var m = c.org.items[s[0]].crop;
    var f = function (id, val) { $(id).value = m ? String(Math.round((val / MM2PT) * 10) / 10) : ''; };
    f('#cropT', m ? m.t : 0); f('#cropB', m ? m.b : 0); f('#cropL', m ? m.l : 0); f('#cropR', m ? m.r : 0);
  }

  /* 缩略图上画出「最后留下来的范围」 */
  function paintCropMark(card, cv, it, dims) {
    var old = card.querySelector('.cropmark'); if (old) old.remove();
    var badge = card.querySelector('.cropbadge'); if (badge) badge.remove();
    if (!it || !it.crop || !dims || !dims.vw || !cv.clientWidth) return;
    var m = it.crop;
    var w = cv.clientWidth, h = cv.clientHeight;
    // 每边最多画到 45%，数值再离谱也只是框贴边，不会翻到对面去
    var l = Math.max(0, Math.min(m.l / dims.vw, 0.45)) * w;
    var r = Math.max(0, Math.min(m.r / dims.vw, 0.45)) * w;
    var t = Math.max(0, Math.min(m.t / dims.vh, 0.45)) * h;
    var b = Math.max(0, Math.min(m.b / dims.vh, 0.45)) * h;
    var el = document.createElement('div');
    el.className = 'cropmark';
    el.style.left = (cv.offsetLeft + l) + 'px';
    el.style.top = (cv.offsetTop + t) + 'px';
    el.style.width = Math.max(6, w - l - r) + 'px';
    el.style.height = Math.max(6, h - t - b) + 'px';
    card.appendChild(el);
    var bd = document.createElement('span');
    bd.className = 'cropbadge';
    bd.textContent = '已裁边';
    bd.title = '上 ' + (m.t / MM2PT).toFixed(1) + ' / 下 ' + (m.b / MM2PT).toFixed(1) +
               ' / 左 ' + (m.l / MM2PT).toFixed(1) + ' / 右 ' + (m.r / MM2PT).toFixed(1) + ' 毫米';
    card.appendChild(bd);
  }

  async function orgInsertBlank() {
    var c = cur(); if (!c || !c.org || c.kind !== 'pdf') return;
    var s = orgSelected(c), org = c.org;
    var dim = [595.28, 841.79];
    try {
      var p = await c.pdfDoc.getPage(1);
      var vp = p.getViewport({ scale: 1, rotation: 0 });
      dim = [vp.width, vp.height];
    } catch (e) {}
    orgSnapshot(c);
    var news = [];
    if (!s.length) { org.items.push({ blank: true, w: dim[0], h: dim[1] }); news = [org.items.length - 1]; }
    else {
      for (var k = s.length - 1; k >= 0; k--) {
        var i = s[k];
        org.items.splice(i + 1, 0, { blank: true, w: dim[0], h: dim[1] });
        news.unshift(i + 1);
      }
    }
    org.selIdx = news;
    renderOrg();
  }

  /* ---------------- 跨文件插页：把别的 PDF 的页插进当前整理列表 ---------------- */

  // it.file 为空 = 当前文件自己的页；否则去对应文件找 pdfDoc
  function orgDocOf(c, it) {
    if (!it || it.file == null) return c && c.pdfDoc;
    var e = fileById(it.file);
    return e && e.pdfDoc;
  }

  function refreshOrgInsertSelect(c) {
    var sel = $('#orgToolsInsert');
    var box = $('#orgInsertFile');
    if (!c || !sel || sel.hidden) return;
    var keep = box.value;
    var others = state.files.filter(function (f) {
      return f.kind === c.kind && !f.err && f !== c;
    });
    // 还没读到的先在后台读，读好后 renderFileList 会再刷一次这个下拉框
    others.forEach(function (f) { if (!f.info) ensureInfo(f); });
    box.innerHTML = others.length
      ? others.map(function (f) {
          var label = f.info ? ('（' + f.info.count + ' 页）') : '（读取中…）';
          return '<option value="' + f.id + '">' + PT.escapeHtml(PT.shortTitle(f.name, 16)) + label + '</option>';
        }).join('')
      : '<option value="">（没有别的' + (c.kind === 'pptx' ? ' PPT' : ' PDF') + '，先到上面添加）</option>';
    if (others.some(function (f) { return f.id === keep; })) box.value = keep;
    $('#btnOrgInsert').disabled = !others.length;
  }

  async function orgInsertFrom(id, rangeText) {
    var c = cur();
    if (!c || !orgLike(c.kind)) return toast('页面整理里只有 PDF 和 PPT 支持插页', true);
    if (!c.info) return toast('文件还在读取，等一下再试', true);
    var f = fileById(id);
    if (!f || f.kind !== c.kind || f.err) return toast('这份文件不能插（可能没读取成功，或格式和当前文件不同）', true);
    await ensureInfo(f);
    if (f.err) return toast(f.name + '：' + f.err, true);
    var groups;
    try {
      groups = PT.parseRangeGroups(rangeText || '全部', f.info.count);
    } catch (e) { return toast(e.message, true); }
    var pages = [];
    groups.forEach(function (g) { g.forEach(function (p) { if (pages.indexOf(p) < 0) pages.push(p); }); });
    if (!pages.length) return toast('「' + f.name + '」里没有这些页（它一共 ' + f.info.count + ' 页）', true);
    var org = ensureOrg(c);
    orgSnapshot(c);
    var s = orgSelected(c);
    var at = s.length ? Math.max.apply(null, s) + 1 : org.items.length;
    var made = pages.map(function (p) { return { file: f.id, src: p, rot: null }; });
    org.items = org.items.slice(0, at).concat(made, org.items.slice(at));
    var idx = [];
    for (var i = 0; i < made.length; i++) idx.push(at + i);
    org.selIdx = idx;
    org.anchor = at;
    renderOrg();
    toast('已插入《' + f.name + '》的 ' + pages.length + ' 页，在选中页后面');
  }

  function orgUndo() {
    var c = cur(); if (!c || !c.org || !c.org.undo.length) return;
    var org = c.org;
    org.redo.push(JSON.stringify(org.items));
    org.items = JSON.parse(org.undo.pop());
    org.selIdx = org.selIdx.filter(function (i) { return i < org.items.length; });
    renderOrg();
  }

  function orgRedo() {
    var c = cur(); if (!c || !c.org || !c.org.redo.length) return;
    var org = c.org;
    org.undo.push(JSON.stringify(org.items));
    org.items = JSON.parse(org.redo.pop());
    org.selIdx = org.selIdx.filter(function (i) { return i < org.items.length; });
    renderOrg();
  }

  function orgReset() {
    var c = cur(); if (!c || !c.org || !c.info) return;
    orgSnapshot(c);
    var items = [];
    for (var i = 1; i <= c.info.count; i++) items.push({ src: i, rot: null });
    c.org.items = items;
    c.org.selIdx = [];
    renderOrg();
  }

  async function orgFindBlanks() {
    var c = cur();
    if (!c || !c.org || c.kind !== 'pdf' || state.busy) return;
    state.busy = true;
    $('#btnRun').disabled = true; $('#btnStop').hidden = false; PT.cancel.flag = false;
    try {
      var hits = [];
      for (var i = 0; i < c.org.items.length; i++) {
        PT.checkCancel();
        var it = c.org.items[i];
        if (it.blank) { hits.push(i); continue; }
        if (it.file != null) continue; // 别的文件插进来的页不在这里检测
        if (c.org.blanks[it.src] == null) {
          setStatus('检查空白页 ' + (i + 1) + '/' + c.org.items.length + ' …');
          setBar((i + 1) / c.org.items.length * 100);
          c.org.blanks[it.src] = await PT.pdfjs.isBlank(c.pdfDoc, it.src);
        }
        if (c.org.blanks[it.src]) hits.push(i);
      }
      c.org.selIdx = hits;
      setStatus('');
      renderOrg();
      toast(hits.length ? ('挑出 ' + hits.length + ' 张空白页，看一眼后点「删除」') : '没找到空白页，挺好');
    } catch (e) {
      if (e && e.cancelled) setStatus('已停止');
      else toast((e && e.message) || String(e), true);
    } finally {
      state.busy = false; $('#btnRun').disabled = false; $('#btnStop').hidden = true; PT.cancel.flag = false; setBar(0);
    }
  }

  /* ---------------- 拆分方式 UI ---------------- */
  function modeAvailable(k, val) {
    if (val === 'exact_page') return !!(window.PTNative && window.PTNative.wordSplit);
    return true;
  }

  function refreshModeSelect() {
    var k = curKind(), sel = $('#mode');
    var list = (MODES[k] || []).filter(function (m) { return modeAvailable(k, m[0]); });
    var keep = sel.value;
    sel.innerHTML = list.map(function (m) { return '<option value="' + m[0] + '">' + m[1] + '</option>'; }).join('');
    if (list.some(function (m) { return m[0] === keep; })) sel.value = keep;
    toggleModeRows();
  }

  function toggleModeRows() {
    var tab = currentTab(), k = curKind();
    var isDiff = tab === 'diff';
    var hideOutputSettings = isDiff || (tab === 'searchable' && !(window.PTNative && PTNative.ocrPdf));
    $('#nameSettings').hidden = isDiff || tab === 'merge' || tab === 'compress' || tab === 'searchable';
    $('#lockSettings').hidden = hideOutputSettings;
    $('#rowOpenValidate').hidden = hideOutputSettings;
    $('#rowOut').hidden = hideOutputSettings;
    // 文字稿 / 图片导出只对「拆分 + PDF」有意义，别的组合藏起来免得误会
    $('#rowExtract').hidden = !(k === 'pdf' && tab === 'split');
    // 盖章：拆分和页面整理都会产出新 PDF
    $('#rowStamp').hidden = !(k === 'pdf' && (tab === 'split' || tab === 'arrange'));
    // 体积上限：凡是能产出多份 PDF 的入口都用得上；压缩页本身就在压，不重复套
    $('#rowCap').hidden = !(k === 'pdf' && (tab === 'split' || tab === 'arrange' || tab === 'merge'));
    // 压缩只产出一份，不需要「每份校验」；对比根本不产出文件
    var valLabel = $('#chkValidate') && $('#chkValidate').closest('label');
    if (valLabel) valLabel.hidden = isDiff || tab === 'compress';
    $('#btnRun').textContent = { merge: '合并成一个 PDF', arrange: '生成新文件', compress: '压缩这个文件',
      diff: '对比这两份', searchable: '生成可搜索 PDF' }[tab] || '开始拆分';
    if (tab === 'searchable') { $('#pickerHead').hidden = true; return; }
    var m = $('#mode').value, info = cur() && cur().info;
    $('#rowN').hidden = !(m === 'fixed' || m === 'every_n_blocks');
    $('#rowRanges').hidden = m !== 'ranges';
    $('#rowCuts').hidden = m !== 'at_pages';
    $('#rowLevel').hidden = !(m === 'bookmark' || m === 'heading');
    $('#rowWordBreak').hidden = !(k === 'docx' && (m === 'rendered_page' || m === 'fixed' || m === 'ranges'));
    $('#rowSize').hidden = m !== 'size';
    $('#rowKeyword').hidden = m !== 'keyword';
    $('#rowSelMerge').hidden = m !== 'selected';
    $('#pickerHead').hidden = m !== 'selected';
    var hint = '';
    if (k === 'docx' && m === 'rendered_page' && info && !info.hasRenderedInfo) {
      hint = '⚠ 这份 Word 没记下分页，按页拆会不准。建议改用「按标题拆」，或先在 Word 里打开、保存一次。';
    }
    if (k === 'docx' && m === 'rendered_page' && info && info.hasRenderedInfo) {
      hint = '这份 Word 记下了 ' + info.lrpbTotal + ' 处分页，大约 ' + info.pageCount + ' 页（只能估算）';
    }
    if (k === 'pdf' && m === 'bookmark') {
      hint = info && info.outline && info.outline.length ? ('这份 PDF 有 ' + info.outline.length + ' 条目录 / 书签') : '⚠ 这份 PDF 没有目录 / 书签，请换一种拆法';
    }
    if (k === 'docx' && m === 'exact_page') {
      hint = '会用你电脑上装的 Word 真正分页，再把每一页单独存成一个 Word 文件（比「尽量按页拆」准）。会打开 Word 处理，页多时需要等一会儿；没装 Word 就用不了这个选项。';
    }
    if (k === 'size') hint = '按大小切要反复试算，页多时会慢一些';
    if (k === 'pdf' && m === 'keyword' && $('#kwOcrHint')) {
      $('#kwOcrHint').textContent = (window.PTNative && window.PTNative.ocrImage)
        ? '扫描件没有文字层时，会用内置的离线 OCR 引擎识别（light-ocr / PP-OCRv6；离线，页多会慢一些）'
        : '当前版本不能识别图片里的字；此功能需要 Windows 桌面版';
    }
    if (k === 'pptx' && m === 'section') {
      var secs = info && info.sections ? info.sections : [];
      hint = secs.length
        ? ('找到 ' + secs.length + ' 节：' + secs.slice(0, 4).map(function (s) { return s.name; }).join('、') + (secs.length > 4 ? ' …' : ''))
        : '⚠ 这份 PPT 没有分节，请换一种拆法';
    }
    if (k === 'selected') hint = '在下面预览里点选页面，点选的顺序就是生成的顺序';
    $('#modeHint').textContent = hint;
  }

  // 整份共用的大资源（嵌入字体 / 跨页图片）会让每份产物各带一份，提前算给使用者看
  function sharedPlain(sh) {
    if (!sh || !sh.items.length) return '';
    if (sh.everyOneExtra < 5 * 1024 * 1024) return '';
    var top = sh.items[0];
    var kindName = top.kind === 'font' ? '嵌入字体' : '图片';
    var label = top.kind === 'font' && top.label ? '「' + top.label + '」' : '';
    return kindName + label + ' ' + PT.fmtSize(top.bytes) + ' 被 ' + top.usedBy +
      ' 页共用：逐页拆会每份各带一份，大约多占 ' + PT.fmtSize(sh.everyOneExtra) +
      (sh.sampled ? '（按前 ' + sh.pages + ' 页估算）' : '');
  }

  function sharedWarn(info) {
    var plain = sharedPlain(info.shared);
    if (!plain) return '';
    return '<span class="warn">⚠ ' + plain + '。想控制体积就改成「每 N 页一份」，或减少份数。</span>';
  }

  function renderDocInfo() {
    var c = cur(), el = $('#docInfo');
    if (lastChk && lastChk.entry !== c) { lastChk = null; $('#chkBox').hidden = true; }
    if (metaOwner && metaOwner !== c) { metaOwner = null; lastMeta = null; $('#metaBox').hidden = true; }
    if (UISTATE.form && UISTATE.form.entry !== c) { UISTATE.form = null; $('#formBox').hidden = true; }
    if (UISTATE.mark && UISTATE.mark.entry !== c) { UISTATE.mark = null; $('#markBox').hidden = true; }
    if (UISTATE.pn && UISTATE.pn.entry !== c) { UISTATE.pn = null; $('#pnBox').hidden = true; }
    if (UISTATE.rot && UISTATE.rot.entry !== c) { UISTATE.rot = null; $('#rotBox').hidden = true; }
    if (UISTATE.att && UISTATE.att.entry !== c) { UISTATE.att = null; $('#attBox').hidden = true; }
    if (!c) { el.innerHTML = ''; return; }
    if (c.err) { el.innerHTML = '<span class="warn">' + PT.escapeHtml(c.err) + '</span>'; return; }
    if (!c.info) { el.innerHTML = '<span class="muted">正在读取…</span>'; return; }
    var info = c.info, parts = ['<span>文件：<b>' + PT.escapeHtml(c.name) + '</b></span>', '<span>大小：<b>' + PT.fmtSize(c.size) + '</b></span>'];
    if (c.kind === 'pdf') {
      parts.push('<span>页数：<b>' + info.count + '</b></span>');
      parts.push('<span>目录 / 书签：<b>' + (info.outline.length || 0) + '</b></span>');
      if (info.crypt) {
        parts.push('<span><span class="locktag">有打开密码</span> 已在本机解开' +
          (info.crypt.owner ? '（用的管理密码）' : '') + '</span>');
        parts.push('<button class="ghost sm" id="btnSavePlain" title="导出一份没有密码的 PDF">另存无密码副本</button>');
      }
      if (info.fixed) {
        parts.push('<span><span class="fixtag">结构已自动修复</span> ' +
          (info.fixed.flatPages ? '页序按对象号重排，个别页可能和原来的目录顺序不同' : '重建了交叉引用表和文件目录') + '</span>');
      }
      parts.push(sharedWarn(info));
      if (info.atts && info.atts.count) {
        parts.push('<span>附件：<b>' + info.atts.count + '</b> 个</span>');
        parts.push('<button class="ghost sm" id="btnAtts" title="列出这份 PDF 里内嵌的文件并导出；只解 Flate 压缩，别的滤镜会说清">查看附件</button>');
      } else if (info.attsErr) {
        parts.push('<span class="muted">附件：没读出来（' + PT.escapeHtml(info.attsErr) + '）</span>');
      }
      parts.push('<button class="ghost sm" id="btnCheckFile" title="只读检查：结构坏在哪、能不能修，不改动文件">体检结构</button>');
      parts.push('<button class="ghost sm" id="btnCleanMeta" title="清掉作者、标题、时间、附件这类隐藏信息，页面正文不动">清除隐私信息</button>');
      parts.push('<button class="ghost sm" id="btnFillForm" title="只改表单里填进去的值，页面的字、线、表格框一个字都不动">填表格字段</button>');
      parts.push('<button class="ghost sm" id="btnWatermark" title="往页面上贴一层透明的水印字，正文一个字都不改">盖水印</button>');
      parts.push('<button class="ghost sm" id="btnPagenum" title="给每页加页码，页码是能选中、能搜索的真文字，正文一个字都不改">加页码</button>');
      parts.push('<button class="ghost sm" id="btnRotate" title="把倒着扫出来的页翻正：只改每页的方向标记，页面上的字、线、图片一个字节都不动">转方向</button>');
      parts.push('<button class="ghost sm" id="btnNup" title="把几页等比缩小拼到一张纸上，纸上的字还是原来那些字">拼图（几合1）</button>');
    } else if (c.kind === 'docx') {
      parts.push('<span>大约页数：<b>' + info.pageCount + '</b></span>');
      parts.push('<span>段落数：<b>' + info.blockCount + '</b></span>');
      parts.push('<span>页码来源：<b>' + (info.signal === 'rendered' ? 'Word 保存时记下的分页（比较准）' : (info.hardTotal ? '手动分页符（只作参考）' : '没有页码信息（建议按标题拆）')) + '</b></span>');
      parts.push('<span>图片等素材：<b>' + (info.media.length || 0) + '</b></span>');
    } else if (c.kind === 'pptx') {
      parts.push('<span>幻灯片：<b>' + info.count + '</b></span>');
      parts.push('<span>图片等素材：<b>' + (info.media.length || 0) + '</b></span>');
      var hidden = info.slides.filter(function (s) { return s.hidden; }).length;
      if (hidden) parts.push('<span>隐藏页：<b>' + hidden + '</b></span>');
      if (info.sections && info.sections.length) parts.push('<span>分节：<b>' + info.sections.length + '</b> 节</span>');
    }
    el.innerHTML = parts.join('');
  }

  /* ---------------- 结构体检：分档说清「坏在哪、能不能修」 ---------------- */
  var lastChk = null;

  /* 体检看的是磁盘上那份原件，不是解密/修复后的内存副本；原件读不到了才退回内存 */
  async function checkSource(c) {
    if (c.file && typeof c.file.arrayBuffer === 'function') {
      try { return new Uint8Array(await c.file.arrayBuffer()); } catch (e) { /* 文件被移走或改名 */ }
    }
    return c.buf;
  }

  async function runCheck() {
    var c = cur();
    if (!c) return;
    if (c.kind !== 'pdf') return toast('结构体检只支持 PDF', true);
    var box = $('#chkBox');
    box.hidden = false;
    box.scrollIntoView({ block: 'nearest' });
    $('#chkSum').textContent = '正在体检…';
    $('#chkList').innerHTML = '';
    $('#btnChkExport').hidden = true;
    var rep;
    try {
      rep = await PT.crypt.check(await checkSource(c));
    } catch (e) {
      lastChk = null;
      $('#chkSum').textContent = '';
      $('#chkList').innerHTML = '<li><span class="warn">体检没跑成：</span>' + PT.escapeHtml((e && e.message) || String(e)) + '</li>';
      $('#btnChkExport').hidden = true;
      logNote(c.name, '结构体检', '没跑成', (e && e.message) || String(e), 'warn');
      return;
    }
    lastChk = { entry: c, rep: rep };
    logNote(c.name, '结构体检', rep.ok ? '没发现问题' : rep.level,
      '错误 ' + rep.errors.length + ' · 警告 ' + rep.warnings.length + ' · 说明 ' + rep.notes.length +
      (rep.pages != null ? ' · ' + rep.pages + ' 页' : '') + ' · 用了 ' + rep.ms + ' 毫秒', rep.ok ? 'ok' : 'warn');
    paintCheck();
  }

  function paintCheck() {
    var rep = lastChk.rep;
    var rows = [];
    rep.errors.forEach(function (x) { rows.push(['错误', 'warn', x.msg]); });
    rep.warnings.forEach(function (x) { rows.push(['警告', 'warn', x.msg]); });
    rep.notes.forEach(function (x) { rows.push(['说明', 'muted', x.msg]); });
    if (!rows.length) rows.push(['结论', 'muted', '外壳、交叉引用表、页树都对得上，没发现问题']);
    else if (rep.errors.length) rows.push(['说明', 'muted', '体检看的是这份文件自身的结构；标了错误也不代表打不开，多数阅读器会忍着读']);
    $('#chkSum').innerHTML = '<span class="' + (rep.ok ? 'muted' : 'warn') + '">结论：<b>' + rep.level + '</b></span>' +
      '<span class="muted"> · ' + (rep.pages != null ? rep.pages + ' 页 · ' : '') +
      (rep.objects != null ? rep.objects + ' 个对象 · ' : '') + '用了 ' + rep.ms + ' 毫秒</span>';
    $('#chkList').innerHTML = rows.map(function (r) {
      return '<li><span class="' + r[1] + '">' + r[0] + '：</span>' + PT.escapeHtml(r[2]) + '</li>';
    }).join('');
    $('#btnChkExport').hidden = false;
  }

  function checkCsv() {
    var c = lastChk.entry, rep = lastChk.rep;
    var lines = [['文件', '结论', '页数', '对象数', '级别', '内容'].map(csvCell).join(',')];
    var add = function (tag, items) {
      items.forEach(function (x) {
        lines.push([c.name, rep.level, rep.pages, rep.objects, tag, x.msg].map(csvCell).join(','));
      });
    };
    add('错误', rep.errors); add('警告', rep.warnings); add('说明', rep.notes);
    if (lines.length === 1) lines.push([c.name, rep.level, rep.pages, rep.objects, '结论', '没发现问题'].map(csvCell).join(','));
    return '\uFEFF' + lines.join('\r\n');
  }

  async function exportCheck() {
    if (!lastChk) return toast('先体检一次，再导出报告', true);
    var name = '结构体检_' + PT.stripExt(lastChk.entry.name) + '.csv';
    try {
      var res = await PT.emitOutputs([{ name: name, data: new TextEncoder().encode(checkCsv()) }], '结构体检');
      toast(res.kind === 'dir' ? '体检报告已保存到输出文件夹' : '体检报告已开始下载');
    } catch (e) {
      failToast(e, '导出失败');
    }
  }

  /* ---------------- 隐私信息清洗：默认只动外壳；填了要抹的字，才连页面正文一起抹 ---------------- */
  var lastMeta = null;
  var metaOwner = null;

  function metaOpts() {
    return {
      info: $('#metaInfo').checked,
      xmp: $('#metaXmp').checked,
      attachments: $('#metaFiles').checked,
      annotAuthors: $('#metaAnnot').checked,
      neutral: $('#metaNeutral').checked,
      purgeOrphans: $('#metaPurgeOrphans').checked,
      force: $('#metaForce').checked
    };
  }

  /* 关键词留空 = 一个正文都不碰；页码写法沿用拆分那套解析 */
  function redactOpts(total) {
    var words = ($('#redactWords').value || '').split(/[,;，；]+/).map(function (s) { return s.trim(); }).filter(Boolean);
    var pats = ($('#redactPats').value || '').split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
    var areas = redactAreas.map(function (a) {
      return { page: a.page, disp: { x: a.left * MM2PT, y: a.top * MM2PT, w: a.w * MM2PT, h: a.h * MM2PT },
               color: a.white ? [1, 1, 1] : [0, 0, 0] };
    });
    if (!words.length && !pats.length && !areas.length) return null;
    var txt = ($('#redactPages').value || '').trim();
    return { keywords: words, patterns: pats, areas: areas, pages: txt ? PT.parsePageSpec(txt, total) : 'all',
             hidden: !$('#chkHidden') || $('#chkHidden').checked };
  }

  /* ---------------- 圈一块抹掉：界面按毫米量，引擎按 pt 算（显示坐标，原点在左上角） ---------------- */
  var redactAreas = [];

  function areaText(a, i) {
    return '圈 ' + (i + 1) + '：第 ' + a.page + ' 页 · 距上 ' + a.top + ' / 距左 ' + a.left +
      ' 毫米 · ' + a.w + ' × ' + a.h + ' 毫米 · ' + (a.white ? '盖白' : '盖黑') +
      (a.over ? '（' + a.over + '）' : '');
  }

  /* 页面多大要问 pdf.js 的视口（它已经算过 /Rotate，量出来的就是显示出来的样子）。
     拿到尺寸才拦得住填错的圈，把毫米当磅填、圈画到页外面，引擎只会报「这块里没字」，看不出是填错了。 */
  function areaOver(a, d) {
    if (!d || !d.w || !d.h) return '';
    var pw = d.w / MM2PT, ph = d.h / MM2PT, out = [];
    if (a.left + a.w > pw + 0.5) out.push('往右超出页面 ' + Math.round((a.left + a.w - pw) * 10) / 10 + ' 毫米');
    if (a.top + a.h > ph + 0.5) out.push('往下超出页面 ' + Math.round((a.top + a.h - ph) * 10) / 10 + ' 毫米');
    return out.join('，');
  }

  function areaSvg(a) {
    var d = a.dims;
    if (!d || !d.w || !d.h) return '';
    var W = 26, H = Math.max(16, Math.round(W * d.h / d.w));
    var x = a.left * MM2PT / d.w * W, y = a.top * MM2PT / d.h * H;
    var w = a.w * MM2PT / d.w * W, h = a.h * MM2PT / d.h * H;
    return '<svg class="areapic" style="vertical-align:-8px;margin-right:8px" width="' + W + '" height="' + H +
      '" viewBox="0 0 ' + W + ' ' + H + '">' +
      '<rect x="0.5" y="0.5" width="' + (W - 1) + '" height="' + (H - 1) + '" fill="none" stroke="#7c8798"/>' +
      '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + w.toFixed(1) + '" height="' + h.toFixed(1) +
      '" fill="' + (a.white ? 'rgba(245,245,245,0.7)' : 'rgba(232,86,79,0.55)') + '" stroke="#e8564f"/></svg>';
  }

  function refreshAreaDims() {
    var todo = redactAreas.filter(function (a) { return !a.dimmed; });
    var c = cur();
    if (!todo.length || !c || !c.pdfDoc) return;
    Promise.all(todo.map(function (a) {
      var pr;
      try { pr = c.pdfDoc.getPage(a.page); } catch (e) { pr = Promise.resolve(null); }
      return (pr || Promise.resolve(null)).then(function (pg) {
        var vp = pg.getViewport({ scale: 1 });
        a.dims = { w: vp.width, h: vp.height };
      }).catch(function () { }).then(function () {
        a.dimmed = true;
        a.over = areaOver(a, a.dims);
      });
    })).then(function () { paintAreas(); }).catch(function () { });
  }

  function paintAreas() {
    var box = $('#redactAreaList');
    box.hidden = !redactAreas.length;
    box.innerHTML = redactAreas.map(function (a, i) {
      return '<li>' + areaSvg(a) + '<span class="muted">' + PT.escapeHtml(areaText(a, i)) + '</span>' +
        '<button data-arearm="' + i + '">去掉</button></li>';
    }).join('');
    refreshAreaDims();
  }

  function mmVal(id, label) {
    var raw = String($(id).value || '').trim();
    var n = Number(raw);
    if (!raw || isNaN(n) || n <= 0) { toast('圈块的「' + label + '」要填一个大于 0 的毫米数', true); return null; }
    if (n > 1000) { toast('圈块的「' + label + '」大到 ' + n + ' 毫米，多半填错了', true); return null; }
    return Math.round(n * 10) / 10;
  }

  function areaAdd() {
    var c = cur();
    if (!c) return toast('先打开一份 PDF', true);
    var pg = Number(String($('#redactAreaPage').value || '').trim());
    if (!(pg >= 1) || Math.floor(pg) !== pg) return toast('圈块的页码要填一个正整数', true);
    if (c.info && c.info.count && pg > c.info.count) return toast('这份一共 ' + c.info.count + ' 页，没有第 ' + pg + ' 页', true);
    var top = mmVal('#redactAreaTop', '距上'), left = mmVal('#redactAreaLeft', '距左');
    var w = mmVal('#redactAreaW', '宽'), h = mmVal('#redactAreaH', '高');
    if (top == null || left == null || w == null || h == null) return;
    var a = { page: pg, top: top, left: left, w: w, h: h, white: $('#redactAreaColor').value === '1' };
    redactAreas.push(a);
    ['#redactAreaTop', '#redactAreaLeft', '#redactAreaW', '#redactAreaH'].forEach(function (id) { $(id).value = ''; });
    paintAreas();
    if (c.pdfDoc) {
      c.pdfDoc.getPage(pg).then(function (p) {
        var vp = p.getViewport({ scale: 1 });
        var msg = areaOver(a, { w: vp.width, h: vp.height });
        if (msg) toast('这个圈' + msg + '，圈到页外面抹不到字，检查一下单位是不是把毫米填成了磅', true);
      }).catch(function () { });
    }
  }

  function metaFail(e) {
    var msg = (e && e.message) || String(e);
    $('#metaSum').textContent = '';
    $('#metaList').innerHTML = '<li><span class="warn">没能清洗：</span>' + PT.escapeHtml(msg) + '</li>';
    if (msg.indexOf('数字签名') >= 0) { $('#metaForceWrap').hidden = false; $('#metaForce').focus(); }
    else if (msg.indexOf('口令') >= 0) { $('#metaList').innerHTML += '<li><span class="muted">带口令的件先回到拆分页解锁，再来抹字清洗。</span></li>'; }
    var c = cur();
    if (c) logNote(c.name, '清洗 / 抹字', '没动手（已拦下）', msg, 'warn');
  }

  function openMetaBox() {
    var c = cur();
    if (!c) return;
    if (c.kind !== 'pdf') return toast('清除隐私信息只支持 PDF', true);
    var box = $('#metaBox');
    box.hidden = false;
    metaOwner = c;
    box.scrollIntoView({ block: 'nearest' });
    $('#metaSum').textContent = '勾好要清的项目，点「开始清洗」';
    $('#metaList').innerHTML = '';
    $('#btnMetaExport').hidden = true;
    $('#metaForceWrap').hidden = true;
    $('#metaForce').checked = false;
    $('#redactWords').value = '';
    $('#redactPats').value = '';
    $('#redactPages').value = '';
    $('#chkHidden').checked = true;
    redactAreas = [];
    paintAreas();
    lastMeta = null;
  }

  /* ---------------- 内嵌附件 → web/js/ui-attachments.js（点「查看附件」才加载） ---------------- */

  function flatText(s) { return String(s || '').replace(/\s+/g, '').toLowerCase(); }

  /* 只有图片的页：文字层里没有字可抹，图上印着的仍原样留着。
     桌面版顺手用本机 OCR 看一眼这几个词在不在图里，抹不掉，但必须说出来；
     网页版没有 OCR，只能如实说「读不了图里的字」。一次最多查 8 页，剩下的如实报数。 */
  async function scanImagePages(srcBytes, red, onNote) {
    var pages = (red.imageOnly || []).map(function (x) { return x.page; });
    if (!pages.length) return;
    red.picPages = pages;
    if (!(window.PTNative && window.PTNative.ocrImage)) return;
    var todo = pages.slice(0, 8), found = [], failed = 0;
    var doc;
    try { doc = await PT.pdfjs.open(srcBytes.slice(0)); } catch (e) { red.picFailed = -1; return; }
    var cv = document.createElement('canvas');
    for (var i = 0; i < todo.length; i++) {
      PT.checkCancel();
      if (onNote) onNote('第 ' + todo[i] + ' 页只有图片，正在用本机 OCR 看图上有没有这些词（' + (i + 1) + '/' + todo.length + '）…');
      try {
        await PT.pdfjs.renderToCanvas(doc, todo[i], cv, 1400);
        var r = await window.PTNative.ocrImage(cv.toDataURL('image/png'));
        var hay = flatText((r && r.text) || '');
        var hit = red.keywords.filter(function (w) { return hay.indexOf(flatText(w)) >= 0; });
        (red.patterns || []).forEach(function (pt) {
          try { if (new RegExp(pt, 'i').test(hay)) hit.push('re:' + pt); } catch (e) { }
        });
        if (hit.length) found.push({ page: todo[i], words: hit });
      } catch (e) { failed++; }
      if (i % 2 === 1) await new Promise(function (res) { setTimeout(res, 0); });
    }
    red.picScanned = todo.length;
    red.picOver = pages.length - todo.length;
    red.picHits = found;
    red.picFailed = failed;
  }

  /* 抹字那一段的行：命中与否、读不出的字、共用模板、产物自查，一条都不藏 */
  function redactLabel(w) {
    return w.indexOf('re:') === 0 ? '正则「' + w.slice(3) + '」' : '「' + w + '」';
  }
  /* 留痕表里普通词保持原样（历史格式，检索脚本按原词对），只有规律加标记 */
  function trailLabel(w) {
    return w.indexOf('re:') === 0 ? '正则「' + w.slice(3) + '」' : w;
  }
  function redactRows(red) {
    var rows = [];
    var hid = red.hidden || { skipped: {} };
    var labels = red.labels || red.keywords;
    labels.forEach(function (w) {
      var n = red.hits[w];
      var ent = red.perWord[w] || [];
      var name = redactLabel(w);
      var body = ent.filter(function (h) { return !h.where; });
      var off = ent.filter(function (h) { return h.where; });
      if (!n) { rows.push(['没找到', 'warn', name + '在这份的正文、批注、表单和书签里一处也没读到，产物里这些字还是原样']); return; }
      var pg = [];
      body.forEach(function (h) { if (pg.indexOf(h.page) < 0) pg.push(h.page); });
      rows.push(body.length
        ? ['正文抹掉', 'ok', name + '命中 ' + body.length + ' 处，落在第 ' + pg.slice(0, 4).join('、') + ' 页' +
            (pg.length > 4 ? '（共 ' + pg.length + ' 页）' : '')]
        : ['正文抹掉', 'muted', name + '在正文里没有（页面上看不见），但下面这些地方藏着它']);
      if (off.length) {
        var kinds = [];
        off.forEach(function (h) { if (kinds.indexOf(h.where) < 0) kinds.push(h.where); });
        rows.push(['隐藏内容抹掉', 'ok', name + '在' + kinds.join('、') + '里还写着 ' + off.length + ' 处，一起抹掉了（原值：' +
          off.slice(0, 3).map(function (h) { return h.text; }).join(' / ') + (off.length > 3 ? ' 等' : '') + '）']);
      }
    });
    var ar = red.area;
    var miss = (ar && ar.missedPages) || [];
    /* rects 只在「圈真的落到了扫过的页」时才计数：一块全落在没勾的页上时 rects 是 0，
       可这块必须照样露面，不然界面看着像「什么都没圈」，把悄悄少抹盖过去了。 */
    if (ar && (ar.rects || miss.length || ar.badBox)) {
      var per = (ar.pages || []).map(function (x) { return '第 ' + x.page + ' 页 ' + x.runs + ' 行'; }).join('、');
      if (ar.rects) {
        rows.push(['圈块抹掉', ar.runs ? 'ok' : 'muted', '圈了 ' + ar.rects + ' 块，抹掉 ' + ar.runs + ' 行、' +
          ar.codes + ' 个字码位' + (per ? '（' + per + '）' : '，一块里也没圈到字') +
          (ar.fill ? '；补了 ' + ar.fill + ' 块实心色' : '')]);
      } else {
        rows.push(['圈块抹掉', 'warn', '圈的 ' + (miss.length + ar.badBox) + ' 块一块也没落到扫过的页上，正文一个字没动']);
      }
      if (ar.blind) rows.push(['圈块口径', 'muted', '其中 ' + ar.blind + ' 行的字机器读不出写的是什么（字体没带对照表），只按位置整条抹掉']);
      if (ar.approx) rows.push(['位置是估的', 'warn', ar.approx + ' 行所在的字体没带字宽表，行宽按整个字宽估算，贴着圈边缘的那一行可能多抹或漏抹，请打开产物对一眼']);
      if (ar.noPos) rows.push(['没敢动', 'warn', '扫过的页上有 ' + ar.noPos + ' 行定不出位置（字体读不出、或画字之前没设字体），圈块没法碰它们，圈里到底有没有这几行说不准，请打开产物对一眼']);
      if (ar.vert) rows.push(['竖排', 'muted', ar.vert + ' 行是竖排（逐字往下摆），按竖排方向算的位置']);
      if (ar.blank) rows.push(['本来就是空白', 'muted', ar.blank + ' 行圈到了但里面已经没字，不用再抹']);
      if (ar.imgIn) rows.push(['图只是盖住', 'warn', '圈里有 ' + ar.imgIn + ' 张图：像素还在文件里，只是被色块盖住，别当成删掉了']);
      if (ar.fillBehind) rows.push(['色块位置', 'warn', ar.fillBehind + ' 块的填充补在原字之前，个别老阅读器可能仍把字画在色块上面']);
      if (ar.noFill) rows.push(['没盖色块', 'warn', ar.noFill + ' 块找不到能补填充的内容流，只删字没盖色']);
      if (ar.badBox) rows.push(['圈得不对', 'warn', ar.badBox + ' 块换算过来宽或高不足一个点，没动']);
      miss.forEach(function (m) { rows.push(['没动的圈', 'warn', '第 ' + (m.page || '？') + ' 页那块：' + m.why]); });
      if (ar.left) rows.push(['圈块自检', 'warn', '抹完再扫一遍这些块：还能定位到 ' + ar.left + ' 行不是空白，请打开产物看一眼' +
        (ar.leftNoPos ? '；另有 ' + ar.leftNoPos + ' 行定不出位置，没法核对' : '')]);
      else if (ar.runs) rows.push(['圈块自检', 'ok', '抹完再扫一遍这些块：里面已经没有读得出的字了' + (ar.imgCover ? '；图里印的字仍在，只是被盖住' : '')]);
    }
    if (red.hitsTotal) {
      rows.push(['抹字范围', 'muted', '扫了 ' + red.scanned + ' 页，改写了 ' + red.streams + ' 段内容流，抹掉 ' +
        red.removedTotal + ' 个字码位' +
        (hid.apScanned ? '；连批注与表单画出来的那 ' + hid.apScanned + ' 段出现流一起扫了' : '') +
        (hid.cleared ? '；字典里的字抹掉 ' + hid.cleared + ' 处' : '')]);
    }
    if (hid.noPage) rows.push(['没动', 'muted', '有 ' + hid.noPage + ' 处不挂在具体页上（书签或未落页的表单），勾了页范围就不碰；要抹它们请选「全部页」']);
    Object.keys(hid.skipped || {}).forEach(function (k) {
      rows.push(['没动', 'warn', k + '：' + hid.skipped[k] + ' 处']);
    });
    red.unreadable.forEach(function (x) { rows.push(['读不出', 'warn', '第 ' + x.page + ' 页有 ' + x.count + ' 个字机器认不出，没有动它们：' + x.why]); });
    if (red.picPages && red.picPages.length) {
      var plist = red.picPages.slice(0, 6).join('、') + (red.picPages.length > 6 ? ' 等 ' + red.picPages.length + ' 页' : ' 页');
      if (red.picHits && red.picHits.length) {
        var pw = [];
        red.picHits.forEach(function (x) { x.words.forEach(function (w) { if (pw.indexOf(w) < 0) pw.push(w); }); });
        rows.push(['图片里还有', 'warn', '第 ' + red.picHits.map(function (x) { return x.page; }).join('、') +
          ' 页没有文字层，本机 OCR 在图上读到了「' + pw.join('」「') + '」，这些字印在图片里，抹不掉；要发出去请用图片编辑，或先把扫描件重新识别成文字再抹']);
      } else if (red.picScanned) {
        rows.push(['图片页', 'muted', '第 ' + plist + '只有图片（没有文字层）：本机 OCR 查了 ' + red.picScanned + ' 页，图上没读到这几个词' +
          (red.picOver ? '；还有 ' + red.picOver + ' 页没查（一次最多查 8 页），这几页请自己看一眼' : '')]);
      } else {
        rows.push(['图片页', 'warn', '第 ' + plist + '只有图片（没有文字层）：图上印着的字本工具抹不到，网页版也读不出图里有没有，要用桌面版才会用本机 OCR 看一眼']);
      }
      if (red.picFailed) rows.push(['图片页', 'warn', red.picFailed < 0
        ? '图片页的 OCR 整份没跑成（打不开渲染），图里有没有这些词没法核对'
        : '有 ' + red.picFailed + ' 页 OCR 没识别成功，这几页图里有没有这些词没法核对']);
    }
    red.skipped.forEach(function (x) { rows.push(['跳过', 'warn', '第 ' + x.page + ' 页整页没敢动：' + x.why]); });
    red.shared.forEach(function (x) { rows.push(['共用模板', 'warn', '第 ' + x.pages.join('、') + ' 页' + x.why]); });
    if (red.verify.checked) {
      rows.push(red.verify.left ? ['自检', 'warn', '抹完自查：产物里还能读到 ' + red.verify.left + ' 处，请打开看一眼']
        : ['自检', 'ok', '抹完自查：产物里再读不到这些词了' + (red.verify.rounds > 1 ? '（补抹了 ' + (red.verify.rounds - 1) + ' 轮）' : '')]);
    }
    return rows;
  }

  function paintMeta(res, base) {
    var red = lastMeta && lastMeta.red;
    var rows = [];
    if (red) redactRows(red).forEach(function (r) { rows.push(r); });
    res.removed.forEach(function (x) { rows.push(['已清掉', 'ok', x]); });
    res.kept.forEach(function (x) { rows.push(['按勾选保留', 'muted', x]); });
    res.notes.forEach(function (x) { rows.push(['说明', 'muted', x]); });
    rows.push(['产物', 'muted', base + '（' + PT.fmtSize(res.inputBytes) + ' → ' + PT.fmtSize(res.outputBytes) +
      (res.delta > 0 ? '，小了 ' + PT.fmtSize(res.delta) : res.delta < 0 ? '，大了 ' + PT.fmtSize(-res.delta) : '') + '）']);
    var hidCleared = red && red.hidden ? (red.hidden.cleared || 0) : 0;
    var kwTxt = red && red.hitsTotal ? '抹了 ' + red.hitsTotal + ' 处' +
      (hidCleared ? '（其中藏在批注 / 表单 / 书签里的 ' + hidCleared + ' 处）' : '') : '';
    var areaTxt = red && red.area && red.area.runs ? '圈掉 ' + red.area.runs + ' 行、' + red.area.codes + ' 个字码位' : '';
    var bodyNote = !red ? '页面正文没动' : ([kwTxt, areaTxt].filter(Boolean).join(' · ') || '一个字都没找到（没改）');
    var dirtyNote = '';
    if (red) {
      if (red.unreadable.length || red.skipped.length) dirtyNote += ' · 有读不出的页，见下面';
      if (red.area && (red.area.approx || red.area.noPos || red.area.imgIn || (red.area.missedPages || []).length)) dirtyNote += ' · 圈块有要核对的，见下面';
      if (red.picHits && red.picHits.length) dirtyNote += ' · 图片页里还有字，见下面';
      else if (red.picPages && red.picPages.length) dirtyNote += ' · 有图片页，图里的字抹不到';
    }
    $('#metaSum').innerHTML = '<span class="ok">清洗完成</span><span class="muted"> · ' + bodyNote + dirtyNote +
      ' · 仍是 ' + res.pages + ' 页 · 产物已存到输出文件夹</span>';
    $('#metaList').innerHTML = rows.map(function (r) {
      return '<li><span class="' + r[1] + '">' + r[0] + '：</span>' + PT.escapeHtml(r[2]) + '</li>';
    }).join('');
    $('#btnMetaExport').hidden = false;
  }

  /* 清单是给审计归档的，所以「原值」照抄，这份 CSV 本身也是敏感件 */
  function metaCsv() {
    var c = lastMeta.entry, res = lastMeta.res, red = lastMeta.red;
    var head = ['文件', '结论', '条目', '页数', '改动历史层数', '原体积', '产物体积', '带数字签名', '清洗时间'];
    var lines = [head.map(csvCell).join(',')];
    var put = function (tag, txt) {
      lines.push([c.name, tag, txt, res.pages, res.revisions,
        PT.fmtSize(res.inputBytes), PT.fmtSize(res.outputBytes),
        res.signed ? '是' : '否', lastMeta.at].map(csvCell).join(','));
    };
    if (red) {
      redactRows(red).forEach(function (r) { put(r[0], r[2]); });
      put('抹字口径', '关键词 ' + (red.keywords.join(' / ') || '（无）') +
        (red.patterns && red.patterns.length ? '；按规律 ' + red.patterns.join(' / ') : '') + '；空白不算、拉丁不分大小写；' +
        '正文按字码整位替换成空白，批注正文、表单填写值与书签标题整条清空；' +
        '批注与控件画出来的字靠扫它们各自的出现流（' + (red.hidden ? red.hidden.apScanned : 0) + ' 段）；' +
        '只有图片、没有文字层的页单独列出（图里印着的字抹不到）');
      if (red.area && (red.area.rects || (red.area.missedPages || []).length)) {
        put('圈块口径', red.area.rects + ' 块（毫米量出来换算成显示坐标）；圈到的整行一并删掉再盖实心色；' +
          '读不出字形的按位置整条删 ' + red.area.blind + ' 行；字宽读不出、位置靠估的 ' + red.area.approx + ' 行；' +
          '定不出位置没敢动的 ' + red.area.noPos + ' 行；圈里被盖住（没删）的图片 ' + red.area.imgIn + ' 张；' +
          '没动的圈 ' + red.area.missedPages.length + ' 个；抹完自查块里还剩 ' + red.area.left + ' 行');
      }
    }
    res.removed.forEach(function (x) { put('已清掉', x); });
    res.kept.forEach(function (x) { put('按勾选保留', x); });
    res.notes.forEach(function (x) { put('说明', x); });
    return '\uFEFF' + lines.join('\r\n');
  }

  async function exportMeta() {
    if (!lastMeta) return toast('先清洗一次，再导出清单', true);
    var name = '隐私清洗清单_' + PT.stripExt(lastMeta.entry.name) + '.csv';
    try {
      var res = await PT.emitOutputs([{ name: name, data: new TextEncoder().encode(metaCsv()) }], '隐私清洗清单');
      toast(res.kind === 'dir'
        ? '清单已存到输出文件夹（里面照抄了被清掉的原值，请按敏感件留存）'
        : '清单已开始下载（里面照抄了被清掉的原值，请按敏感件留存）');
    } catch (e) {
      failToast(e, '导出失败');
    }
  }

  /* 「第 N 页读不出」这种话面板上只显示一次，换文件就没了，留痕要逐页钉住它 */
  function logMetaTrail(c, res, red) {
    if (red) {
      var rl = red.labels || red.keywords;
      var miss = rl.filter(function (w) { return !red.hits[w]; });
      var hh = red.hidden || { cleared: 0, apScanned: 0, skipped: {} };
      if (rl.length) {
        logNote(c.name, '抹字', red.hitsTotal ? '抹掉 ' + red.hitsTotal + ' 处' : '一处也没找到（没改）',
          '词：' + rl.map(trailLabel).join(' / ') + (miss.length ? '；没找到：' + miss.map(trailLabel).join(' / ') : '') +
          ' · 扫 ' + red.scanned + ' 页 · 改写 ' + red.streams + ' 段内容流（含批注与表单的出现流 ' + hh.apScanned + ' 段）' +
          ' · 去掉 ' + red.removedTotal + ' 个字码位' +
          ' · 批注正文 / 表单值 / 书签标题清空 ' + hh.cleared + ' 处' +
          (red.verify.checked ? ' · 自查' + (red.verify.left ? '还剩 ' + red.verify.left + ' 处' : '读不到') : ''),
          red.hitsTotal ? 'ok' : 'warn');
      }
      var arl = red.area || {};
      var arlMiss = arl.missedPages || [];
      if (arl.rects || arlMiss.length) {
        logNote(c.name, '抹字', arl.runs ? '圈掉 ' + arl.runs + ' 行' : (arl.rects ? '圈里没字（没改）' : '圈没落到扫过的页（没改）'),
          arl.rects + ' 块（显示坐标） · 去掉 ' + (arl.codes || 0) + ' 个字码位 · 盖色 ' + (arl.fill || 0) + ' 块' +
          (arl.blind ? ' · 读不出字形、按位置整条删 ' + arl.blind + ' 行' : '') +
          (arl.approx ? ' · 字宽读不出、位置靠估 ' + arl.approx + ' 行' : '') +
          (arl.noPos ? ' · 定不出位置没敢动 ' + arl.noPos + ' 行' : '') +
          (arl.imgIn ? ' · 圈里 ' + arl.imgIn + ' 张图只是被盖住，像素还在文件里' : '') +
          (arlMiss.length ? ' · 没动的圈 ' + arlMiss.length + ' 个' : '') +
          ' · 自查块里还剩 ' + (arl.left || 0) + ' 行',
          arl.runs && !arl.left && !arl.noPos ? 'ok' : 'warn');
      }
      (red.hiddenCleared || []).forEach(function (x) {
        logNote(c.name, '抹字', '抹掉' + x.kind, (x.page ? '第 ' + x.page + ' 页 · ' : '不挂在具体页 · ') + '原值：' + x.text, 'ok');
      });
      Object.keys(hh.skipped || {}).forEach(function (k) {
        logNote(c.name, '抹字', '有一类没动', k + '：' + hh.skipped[k] + ' 处', 'warn');
      });
      if (hh.noPage) {
        logNote(c.name, '抹字', '有 ' + hh.noPage + ' 处没归到页', '勾了页范围，未落页的书签 / 表单不动；要抹它们请选「全部页」', 'warn');
      }
      red.unreadable.forEach(function (x) {
        logNote(c.name, '抹字', '第 ' + x.page + ' 页读不出', x.count + ' 个字没敢动：' + x.why, 'warn');
      });
      if (red.picPages && red.picPages.length) {
        var plog = red.picPages.slice(0, 12).join('、') + (red.picPages.length > 12 ? ' 等 ' + red.picPages.length + ' 页' : ' 页');
        logNote(c.name, '抹字', '第 ' + plog + '只有图片（没有文字层）',
          red.picHits && red.picHits.length
            ? '本机 OCR 在图上读到了「' + red.picHits.map(function (x) { return x.page + '：' + x.words.join('/'); }).join('；') + '」，抹不掉，别当已清干净'
            : (red.picScanned ? '本机 OCR 查了 ' + red.picScanned + ' 页，图上没读到这几个词' + (red.picOver ? '；还有 ' + red.picOver + ' 页没查' : '')
              : '图上印着的字抹不到，网页版也读不出图里有没有'),
          red.picHits && red.picHits.length ? 'warn' : 'muted');
        if (red.picFailed) logNote(c.name, '抹字', '图片页 OCR 没成功',
          red.picFailed < 0 ? '整份没跑成（打不开渲染），图里有没有这些词没法核对' : red.picFailed + ' 页没识别成功，没法核对图里有没有这些词', 'warn');
      }
      red.skipped.forEach(function (x) {
        logNote(c.name, '抹字', '第 ' + x.page + ' 页整页跳过', x.why, 'warn');
      });
      red.shared.forEach(function (x) {
        logNote(c.name, '抹字', '共用模板', '第 ' + x.pages.join('、') + ' 页' + x.why, 'warn');
      });
    }
    logNote(c.name, red ? '清洗 + 抹字' : '清洗', '完成',
      (res.removed.length ? '清掉 ' + res.removed.length + ' 项：' + res.removed.join('；') : '按勾选没有要清的项目') +
      ' · ' + PT.fmtSize(res.inputBytes) + ' → ' + PT.fmtSize(res.outputBytes) + ' · 仍是 ' + res.pages + ' 页' +
      (res.signed ? ' · 原本是签名件' : ''), 'ok');
  }

  async function runMetaClean() {
    var c = cur();
    if (!c) return;
    if (c.kind !== 'pdf') return toast('清除隐私信息只支持 PDF', true);
    var opts = metaOpts();
    var total = c.info && c.info.count ? c.info.count : 0;
    var red;
    try { red = redactOpts(total); } catch (e) { return metaFail(e); }
    $('#metaSum').textContent = red ? '正在清洗（先按关键词与圈块抹掉页面上的字）…' : '正在清洗…';
    $('#metaList').innerHTML = '';
    var src;
    try { src = await checkSource(c); } catch (e) { return metaFail(e); }
    var redRes = null;
    if (red) {
      try { redRes = await PT.pdf.redact(src, red); } catch (e) { return metaFail(e); }
      src = redRes.bytes;
      /* 抹完先看「只有图片的页」：文字层抹不到图里的字，桌面版用本机 OCR 确认一下，
         确认结果只往面板 / 清单 / 留痕里写，绝不改产物 */
      try { await scanImagePages(src, redRes, function (m) { setStatus(m); }); } catch (e) { redRes.picFailed = -1; }
    }
    var res;
    try {
      res = await PT.pdf.cleanMetadata(src, opts);
    } catch (e) {
      return metaFail(e);
    }
    var base = PT.stripExt(c.name) + (redRes ? '_已抹字_已清隐私.pdf' : '_已清隐私.pdf');
    try {
      var out = await PT.emitOutputs([{ name: base, data: res.bytes }], PT.stripExt(c.name) + (redRes ? '_抹字清隐私' : '_已清隐私'));
      lastMeta = { entry: c, res: res, red: redRes, at: new Date().toLocaleString() };
      paintMeta(res, base);
      logMetaTrail(c, res, redRes);
      if (redRes && redRes.picHits && redRes.picHits.length) toast('抹完了，但第 ' +
        redRes.picHits.map(function (x) { return x.page; }).join('、') + ' 页只有图片，图上还印着这些词、抹不到，别当已清干净', true);
      else if (redRes && !redRes.hitsTotal) toast('这些词一个字也没找到，正文保持原样（外壳已按勾选清洗）' +
        (redRes.picPages && redRes.picPages.length ? '；另外第 ' + redRes.picPages.slice(0, 4).join('、') + ' 页是图片页，图里的字抹不到' : ''), true);
      else if (redRes && (redRes.unreadable.length || redRes.skipped.length)) toast('抹了一部分，但有页读不出来，详情在下面，别当已清干净', true);
      else toast(out.kind === 'dir' ? '处理后的 PDF 已存到输出文件夹' : '处理后的 PDF 已开始下载');
    } catch (e) {
      failToast(e, '产物保存失败');
      logNote(c.name, redRes ? '清洗 + 抹字' : '清洗', '改好了但没存下', (e && e.message) || String(e), 'warn');
    }
  }

  /* ---------------- 下面几块面板已搬到按需文件，首屏只留同名入口 ----------------
     水印 / 页码 / 转方向 / 拼图 → web/js/ui-pdf-ops.js（点开对应面板才加载）
     表单字段                    → web/js/ui-form.js（点「填表格字段」才加载）
     入口函数和加载器在文件末尾「按需界面模块」一节。 */

  /* ---------------- 预览 + 勾选 ---------------- */
  var thumbObserver = null;

  function renderPreview() {
    var c = cur(), box = $('#preview');
    box.innerHTML = '';
    box.className = 'preview' + (c && c.kind !== 'pdf' ? ' list' : '');
    if (!c || !c.info) { if (c && c.err) box.innerHTML = '<p class="muted">' + PT.escapeHtml(c.err) + '</p>'; return; }
    if (thumbObserver) { thumbObserver.disconnect(); thumbObserver = null; }

    if (c.kind === 'pdf') {
      thumbObserver = new IntersectionObserver(function (ents) {
        ents.forEach(function (en) {
          if (!en.isIntersecting) return;
          var card = en.target;
          thumbObserver.unobserve(card);
          var pno = parseInt(card.getAttribute('data-page'), 10);
          var cv = card.querySelector('canvas');
          PT.pdfjs.renderToCanvas(c.pdfDoc, pno, cv, 190).catch(function () {});
        });
      }, { root: box, rootMargin: '300px' });
      for (var p = 1; p <= c.info.count; p++) {
        var card = document.createElement('div');
        card.className = 'thumb' + (isSel(p) ? ' sel' : '');
        card.setAttribute('data-page', p);
        card.innerHTML = '<canvas></canvas><div class="cap">第 ' + p + ' 页</div>' + (isSel(p) ? '<span class="ord">' + (state.sel.indexOf(p) + 1) + '</span>' : '');
        card.addEventListener('click', function () { toggleSel(parseInt(this.getAttribute('data-page'), 10)); });
        box.appendChild(card);
        thumbObserver.observe(card);
      }
    } else if (c.kind === 'pptx') {
      c.info.slides.forEach(function (s) {
        var row = document.createElement('div');
        row.className = 'prow' + (isSel(s.num) ? ' sel' : '');
        row.innerHTML = '<span class="pg">第 ' + s.num + ' 页</span><span class="tx">' + PT.escapeHtml(s.title || '(无标题)') +
          (s.notes ? ' <span class="muted">· 备注</span>' : '') + (s.hidden ? ' <span class="warn">· 隐藏</span>' : '') + '</span>';
        row.addEventListener('click', function () { toggleSel(s.num); });
        box.appendChild(row);
      });
    } else if (c.kind === 'docx') {
      var rows = c.info.rows;
      var shown = rows.slice(0, 1500);
      shown.forEach(function (r, idx) {
        var row = document.createElement('div');
        row.className = 'prow' + (isSel(idx + 1) ? ' sel' : '') + (r.heading ? ' t1' : '');
        var mark = r.heading ? '标题' + r.heading + ' ' : '';
        row.innerHTML = '<span class="pg">' + mark + '第' + r.page + '页</span><span class="tx">' + PT.escapeHtml(r.text || '(空段落)') + '</span>';
        row.addEventListener('click', function () { toggleSel(idx + 1); });
        box.appendChild(row);
      });
      if (rows.length > shown.length) {
        var more = document.createElement('p');
        more.className = 'muted';
        more.textContent = '为保持流畅，预览只显示前 ' + shown.length + ' 段（共 ' + rows.length + ' 段）。拆分仍会处理全部内容。';
        box.appendChild(more);
      }
    }
  }

  function isSel(n) { return (state.sel || []).indexOf(n) >= 0; }
  function toggleSel(n) {
    var c = cur(); if (!c || !c.info) return;
    var i = state.sel.indexOf(n);
    if (i >= 0) state.sel.splice(i, 1); else state.sel.push(n);
    c.sel = state.sel;
    // 只重画对应卡片，避免整块闪烁
    var box = $('#preview');
    if (c.kind === 'pdf') {
      var card = box.querySelector('[data-page="' + n + '"]');
      if (card) {
        var idx = state.sel.indexOf(n);
        card.className = 'thumb' + (idx >= 0 ? ' sel' : '');
        var ord = card.querySelector('.ord');
        if (idx >= 0) {
          if (!ord) { ord = document.createElement('span'); ord.className = 'ord'; card.appendChild(ord); }
          ord.textContent = idx + 1;
        } else if (ord) ord.remove();
      }
    } else if (c.kind === 'pptx') {
      var rowsEls = $$('.prow', box);
      var idx2 = c.info.slides.findIndex(function (s) { return s.num === n; });
      if (rowsEls[idx2]) rowsEls[idx2].className = 'prow' + (isSel(n) ? ' sel' : '');
    } else {
      var rowsEls2 = $$('.prow', box);
      if (rowsEls2[n - 1]) rowsEls2[n - 1].className = 'prow' + (isSel(n) ? ' sel' : '') + (c.info.rows[n - 1].heading ? ' t1' : '');
    }
    $('#pickerCount').textContent = '已选 ' + state.sel.length + ' 项';
  }

  function bulkSelect(kind) {
    var c = cur(); if (!c || !c.info) return;
    var total = c.kind === 'pdf' ? c.info.count : (c.kind === 'pptx' ? c.info.count : c.info.rows.length);
    var list = [];
    for (var i = 1; i <= total; i++) {
      if (kind === 'all') list.push(i);
      else if (kind === 'odd' && i % 2 === 1) list.push(i);
      else if (kind === 'even' && i % 2 === 0) list.push(i);
    }
    if (kind === 'none') list = [];
    if (kind === 'inv') {
      var all = [];
      for (var j = 1; j <= total; j++) if (!isSel(j)) all.push(j);
      list = all;
    }
    state.sel = list; c.sel = list;
    renderPreview();
    $('#pickerCount').textContent = '已选 ' + state.sel.length + ' 项';
  }

  /* ---------------- 标签页 ---------------- */
  function currentTab() {
    var t = $('.tab.active');
    return t ? t.getAttribute('data-tab') : 'split';
  }
  function switchTab(name) {
    $$('.tab').forEach(function (b) {
      var active = b.getAttribute('data-tab') === name;
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', String(active));
    });
    $$('.panel').forEach(function (p) { p.hidden = p.getAttribute('data-panel') !== name; });
    $('#filesSection').hidden = name === 'merge';
    toggleModeRows();
    if (name === 'merge') renderMergeList();
    else if (name === 'arrange') renderOrg();
    else if (name === 'compress') renderCmpInfo();
    else if (name === 'diff') prepareDiff();
    else if (name === 'searchable') prepareSearchable();
    else if (name === 'split' && cur()) {
      refreshModeSelect(); renderDocInfo(); renderPreview();
    }
  }

  /* ---------------- 两版对比 ---------------- */
  var diffPicked = { a: false, b: false };
  var lastDiff = null;

  function diffPdfs() {
    return state.files.filter(function (f) { return f.kind === 'pdf' && !f.err && f.info && f.buf; });
  }

  function diffPair() {
    var aEl = $('#diffA'), bEl = $('#diffB');
    if (!aEl || !bEl) return null;
    var list = diffPdfs(), a = null, b = null;
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === aEl.value) a = list[i];
      if (list[i].id === bEl.value) b = list[i];
    }
    return a && b ? { a: a, b: b } : null;
  }

  function prepareDiff() {
    var pending = state.files.filter(function (f) {
      return f.kind === 'pdf' && !f.err && !f.info;
    });
    if (!pending.length) { renderDiffSelects(); return; }
    var info = $('#diffInfo');
    if (info) info.innerHTML = '<span>正在读取 ' + pending.length + ' 份 PDF …</span>';
    Promise.all(pending.map(function (f) { return ensureInfo(f); })).then(function () {
      if (currentTab() === 'diff') renderDiffSelects();
    });
  }

  function renderDiffSelects() {
    var aEl = $('#diffA'), bEl = $('#diffB'), info = $('#diffInfo');
    if (!aEl || !bEl) return;
    var list = diffPdfs(), keepA = aEl.value, keepB = bEl.value;
    var html = list.map(function (f) {
      return '<option value="' + f.id + '">' + PT.escapeHtml(f.name) + '（' + f.info.count + ' 页）</option>';
    }).join('');
    aEl.innerHTML = html;
    bEl.innerHTML = html;
    var has = function (id) {
      return list.some(function (f) { return f.id === id; });
    };
    aEl.value = (diffPicked.a && has(keepA)) ? keepA : (list[0] ? list[0].id : '');
    bEl.value = (diffPicked.b && has(keepB)) ? keepB : (list[1] ? list[1].id : aEl.value);
    if (info && !list.length) info.innerHTML = '<span class="warn">还没有读得动的 PDF。把两版文件拖进上面的虚线框；Word / PPT 请先另存为 PDF。</span>';
    updateDiffInfo();
  }

  function updateDiffInfo() {
    var el = $('#diffInfo');
    if (!el) return;
    var p = diffPair();
    if (!p) {
      el.innerHTML = '<span class="warn">要两份读得动的 PDF 才能比；Word / PPT 请先另存为 PDF。</span>';
      return;
    }
    var sz = function (f) { return PT.fmtSize(f.buf ? f.buf.byteLength : f.size); };
    el.innerHTML =
      '<span>旧版：<b>' + PT.escapeHtml(p.a.name) + '</b> · ' + p.a.info.count + ' 页 · ' + sz(p.a) + '</span>' +
      '<span>新版：<b>' + PT.escapeHtml(p.b.name) + '</b> · ' + p.b.info.count + ' 页 · ' + sz(p.b) + '</span>' +
      '<span>共 ' + diffPdfs().length + ' 份 PDF 可选</span>' +
      (p.a === p.b ? '<span class="warn">两边选的是同一份，会判成完全一样</span>' : '');
  }

  function renderCmpInfo() {
    var el = $('#cmpInfo');
    if (!el) return;
    var c = cur();
    if (!c) { el.innerHTML = ''; return; }
    if (c.err) { el.innerHTML = '<span class="warn">' + PT.escapeHtml(c.err) + '</span>'; return; }
    if (c.kind !== 'pdf') {
      el.innerHTML = '<span class="warn">压缩只对 PDF 有效。Word / PPT 请先在 Office 里「另存为 PDF」。</span>';
      return;
    }
    var t = parseFloat($('#cmpTarget').value);
    el.innerHTML = '<span>文件：<b>' + PT.escapeHtml(c.name) + '</b></span>' +
      '<span>现在：<b>' + PT.fmtSize(c.size) + '</b></span>' +
      '<span>页数：<b>' + (c.info ? c.info.count : '…') + '</b></span>' +
      (isFinite(t) && t > 0 ? '<span>目标：<b>' + t + ' MB</b></span>' : '');
  }

  /* ---------------- 收集参数 ---------------- */
  function collectOpts() {
    var mode = $('#mode').value;
    var o = { mode: mode };
    if (mode === 'fixed' || mode === 'every_n_blocks') o.n = parseInt($('#optN').value, 10) || 1;
    if (mode === 'ranges') o.rangesText = $('#optRanges').value;
    if (mode === 'at_pages') o.splitAt = ($('#optCuts').value || '').split(/[,;，；\s]+/).filter(Boolean).map(Number).filter(function (x) { return x > 1; });
    if (mode === 'bookmark' || mode === 'heading') o.level = parseInt($('#optLevel').value, 10) || 1;
    if (mode === 'size') o.size = parseFloat($('#optSize').value) || 10;
    if (mode === 'keyword') o.keywords = ($('#optKeyword').value || '').split(/[,;，；]+/).map(function (s) { return s.trim(); }).filter(Boolean);
    if (mode === 'selected') o.mergeSelected = ($('input[name=selmode]:checked') || {}).value === 'one';
    o.splitAtBreak = $('#optSplitBreak').checked;
    return o;
  }

  /* ---------------- 拆分计划（PDF） ---------------- */

  // 扫描件没有文字层时，逐页渲染后交给桌面版的内置 OCR（light-ocr，离线；缺失时回退 Windows 自带）
  async function ocrPageTexts(entry, onNote) {
    if (entry.ocrTexts && entry.ocrTexts.length === entry.info.count) return entry.ocrTexts;
    if (!(window.PTNative && window.PTNative.ocrImage)) return null;
    var doc = await PT.pdfjs.open(entry.buf.slice(0));
    var cv = document.createElement('canvas'), out = [];
    for (var p = 1; p <= doc.numPages; p++) {
      PT.checkCancel();
      if (onNote) onNote('扫描件：正在识别第 ' + p + '/' + doc.numPages + ' 页…');
      await PT.pdfjs.renderToCanvas(doc, p, cv, 1400);
      var r = await window.PTNative.ocrImage(cv.toDataURL('image/png'));
      out.push((r && r.text) || '');
      if (p % 4 === 0) await new Promise(function (res) { setTimeout(res, 0); });
    }
    entry.ocrTexts = out;
    var blank = out.filter(function (t) { return !(t || '').replace(/\s+/g, '').length; }).length;
    logNote(entry.name, 'OCR', '本机识别了 ' + out.length + ' 页',
      blank ? blank + ' 页一个字也没认出来' : '用内置离线 OCR 引擎（PP-OCRv6），可能有错字', blank ? 'warn' : 'muted');
    return out;
  }

  /* ---------- 随拆分一起导出的附件（文字稿 / 内嵌图片） ---------- */

  /* 逐页文字，按文件缓存；整份都没有文字层时，桌面版改走本机 OCR 补上 */
  async function pageTextsOf(e) {
    if (e.texts && e.texts.length === e.info.count) return e.texts;
    var doc = e.pdfDoc || (e.pdfDoc = await PT.pdfjs.open(e.buf.slice(0)));
    var texts = await PT.pdfjs.allText(doc, function (i, n) {
      PT.checkCancel();
      if (i % 10 === 0 || i === n) setStatus('提取文字 ' + i + '/' + n);
    });
    var gotAny = texts.some(function (t) { return (t || '').replace(/\s+/g, '').length >= 2; });
    if (!gotAny && window.PTNative && window.PTNative.ocrImage) {
      var ocr = await ocrPageTexts(e, function (m) { setStatus(m); });
      if (ocr) { texts = ocr; e.textsFromOcr = true; }
    }
    e.texts = texts;
    return texts;
  }

  function textBlockFor(e, o, texts) {
    var head = [
      '来源文件：' + e.name,
      '本份页码：第 ' + o.start + '-' + o.end + ' 页（原件共 ' + e.info.count + ' 页）',
      '对应成品：' + o.name,
      e.textsFromOcr ? '文字由本机 OCR（Windows 自带识别引擎）读出，可能有错字。'
                     : '文字取自 PDF 自带的文字层，按阅读顺序排列，版式与原文会有出入。',
      ''
    ].join('\n');
    var body = o.pages.map(function (p) {
      var t = (texts[p - 1] || '').trim();
      return '====== 第 ' + p + ' 页 ======\n' +
        (t || '（这一页没有可读文字：多半是图片页。要用桌面版的本机 OCR 才能识别。）');
    }).join('\n\n');
    return head + body + '\n';
  }

  async function textExtras(e, outs) {
    var texts = await pageTextsOf(e);
    var enc = new TextEncoder();
    return outs.map(function (o) {
      return { name: o.name.replace(/\.pdf$/i, '.txt'), data: enc.encode('\ufeff' + textBlockFor(e, o, texts)), extra: true };
    });
  }

  /* 内嵌图片按对象去重，一张只出一份，名字里带它第一次出现的那一页 */
  async function imageExtras(e) {
    setStatus('正在导出内嵌图片…');
    var r = await PT.pdf.extractImages(e.buf.slice(0), {});
    var base = PT.stripExt(e.name);
    var made = r.images.map(function (im) {
      return { name: base + '_第' + im.pages[0] + '页_图' + im.index + '.' + im.ext, data: im.data, extra: true };
    });
    if (r.skipped.length) {
      toast('另有 ' + r.skipped.length + ' 张图是 CCITT / JBIG2 这类格式，本页导不出来（本工具不重新编码图片）', true);
    }
    if (!made.length && !r.skipped.length) toast('这份 PDF 里没有内嵌图片');
    return made;
  }

  async function pdfChunks(entry, opts, onNote) {    var total = entry.info.count;
    if (opts.mode === 'bookmark') {
      var marks = entry.info.outline.filter(function (b) { return b.level <= opts.level; })
        .sort(function (a, b) { return a.page - b.page; });
      if (!marks.length) throw new Error('这份 PDF 没有第 ' + opts.level + ' 级目录 / 书签，请换一种拆法。');
      var chunks = [], prev = 1;
      marks.forEach(function (b, i) {
        if (b.page > prev) {
          chunks.push({ pages: PT.rangeToArray(prev, b.page - 1), label: '前置页', title: '前置页' });
        }
        prev = b.page;
      });
      // 重新按书签切
      chunks = [];
      for (var i = 0; i < marks.length; i++) {
        var start = marks[i].page;
        var end = (i + 1 < marks.length ? marks[i + 1].page - 1 : total);
        if (end < start) end = start;
        chunks.push({ pages: PT.rangeToArray(start, end), label: marks[i].title, title: marks[i].title });
      }
      var firstStart = marks[0].page;
      if (firstStart > 1) chunks.unshift({ pages: PT.rangeToArray(1, firstStart - 1), label: '前置页', title: '前置页' });
      return chunks;
    }
    if (opts.mode === 'keyword') {
      if (!opts.keywords.length) throw new Error('请填写关键词');
      if (onNote) onNote('正在提取文字以匹配关键词…');
      var texts = await PT.pdfjs.allText(entry.pdfDoc || await PT.pdfjs.open(entry.buf.slice(0)),
        function (i, n) { if (onNote && i % 10 === 0) onNote('读取文字 ' + i + '/' + n); });
      var hasText = texts.some(function (t) { return (t || '').replace(/\s+/g, '').length >= 5; });
      if (!hasText) {
        if (!(window.PTNative && window.PTNative.ocrImage)) {
          throw new Error('这份 PDF 像是扫描件，图片里没有文字层，网页版读不到。请用桌面版（会用 Windows 自带的 OCR 在本机识别），或先用别的工具做一次 OCR。');
        }
        if (onNote) onNote('这是扫描件，正在用本机 OCR 识别（离线，页多会慢一些）…');
        texts = await ocrPageTexts(entry, onNote);
        if (!texts || !texts.some(function (t) { return (t || '').replace(/\s+/g, '').length >= 2; })) {
          throw new Error('OCR 没有读出可用文字。可以换一份清晰一点的扫描件，或改用「按页拆」。');
        }
        entry.info.scanned = true;
      }
      var hit = {};
      texts.forEach(function (t, idx) {
        var low = (t || '').replace(/\s+/g, '');
        opts.keywords.forEach(function (kw) { if (kw && low.indexOf(kw.replace(/\s+/g, '')) >= 0) hit[idx + 1] = true; });
      });
      var pages = Object.keys(hit).map(Number).sort(function (a, b) { return a - b; });
      if (!pages.length) throw new Error('没有页面命中这些关键词：' + opts.keywords.join('、'));
      var chunks2 = pages.map(function (p) { return { pages: [p], label: '命中', title: opts.keywords.join('') }; });
      var rest = [];
      for (var p2 = 1; p2 <= total; p2++) if (!hit[p2]) rest.push(p2);
      if (rest.length) chunks2.push({ pages: rest, label: '其余页', title: '其余页' });
      return chunks2;
    }
    if (opts.mode === 'selected') {
      if (!entry.sel || !entry.sel.length) throw new Error('还没有勾选页面');
      if (opts.mergeSelected) return [{ pages: entry.sel.slice(), label: '所选页', title: '所选页' }];
      return entry.sel.map(function (p) { return { pages: [p], label: '', title: '' }; });
    }
    if (opts.mode === 'size') {
      return await PT.pdf.splitBySize(entry.buf, opts.size, { password: opts.password });
    }
    var chunks3 = PT.buildChunks(opts.mode, opts, total);
    if (!chunks3.length) throw new Error('按当前设置没有得到任何拆分结果');
    return chunks3;
  }

  /* ---------------- 命名 ---------------- */
  function makeNames(outputs, tpl, baseName, startIdx, pad, extName) {
    var used = {}, out = [];
    outputs.forEach(function (o, i) {
      var ctx = {
        name: PT.stripExt(baseName), i: (startIdx || 1) + i, pad: pad,
        start: o.start, end: o.end, total: o.total, title: o.title, label: o.label,
        pages: o.pages || (o.start ? PT.rangeToArray(o.start, o.end) : null)
      };
      var nm = PT.renderName(tpl, ctx) + '.' + extName;
      var n = 1, orig = nm;
      while (used[nm]) { nm = orig.replace(new RegExp('\\.' + extName + '$'), '-' + (++n) + '.' + extName); }
      used[nm] = true;
      out.push(nm);
    });
    return out;
  }

  /* ---------------- 两版对比：结果 ---------------- */
  async function exportDiffReport() {
    if (!lastDiff) return toast('先点「对比这两份」，比完再导出报告', true);
    var res = lastDiff.res;
    var name = '两版对比_' + PT.sanitize(PT.stripExt(lastDiff.a), 30) + '_vs_' +
      PT.sanitize(PT.stripExt(lastDiff.b), 30) + '.csv';
    try {
      var bytes = new TextEncoder().encode(diffReportCsv(lastDiff));
      var out = await PT.emitOutputs([{ name: name, data: bytes }], '两版对比报告');
      var changed = res.pages.filter(function (p) { return p.status !== 'same'; }).length;
      logNote(lastDiff.a + ' ↔ ' + lastDiff.b, '两版对比', '导出报告', changed + ' 页变化 · ' + name, 'ok');
      toast(out.kind === 'dir' ? '对比报告已保存到输出文件夹' : '对比报告已开始下载');
    } catch (e) {
      failToast(e, '导出失败');
    }
  }

  /* 差异图：只画「像素比对里真变了」的页，按比对时同一块纸面、同一倍率重画一遍。
     旧版压成浅灰做底，相差超过容差的像素涂红；最多画前 6 页，超出的如实说没画。 */
  async function showDiffPaint() {
    if (!lastDiff) return toast('先点「对比这两份」，比完再来看差异图', true);
    if (!lastDiff.pxPairs || !lastDiff.pxPairs.length) {
      return toast('这次没有纸面上真变了的页，没有差异图可看', true);
    }
    var box = $('#diffPxBox'), host = $('#diffPxCanvas'), cap = $('#diffPxCap');
    if (!box || !host) return;
    var btn = $('#btnDiffPx');
    btn.disabled = true;
    setStatus('正在画差异图…');
    try {
      var out = await PT.pdf.diffPaint(lastDiff.aBuf, lastDiff.bBuf, lastDiff.pxPairs, { cap: 6 });
      host.innerHTML = '';
      if (!out.done) {
        box.hidden = false;
        cap.textContent = out.why || '差异图没画成';
      } else {
        var drawn = 0, overlapped = 0, skipped = 0;
        out.pages.forEach(function (p) {
          if (p.skip) {
            skipped++;
            var s = document.createElement('div');
            s.className = 'skip';
            s.textContent = '旧第 ' + p.a + ' 页 / 新第 ' + p.b + ' 页：没画（' + p.skip + '）';
            host.appendChild(s);
            return;
          }
          drawn++;
          if (p.overlap) overlapped++;
          var fig = document.createElement('figure');
          fig.appendChild(p.canvas);
          var c = document.createElement('figcaption');
          c.textContent = '旧第 ' + p.a + ' 页 / 新第 ' + p.b + ' 页 · 像素差 ' + diffPxPct(p.ratio) +
            (p.overlap ? '（只画共同可见区）' : '');
          fig.appendChild(c);
          host.appendChild(fig);
        });
        box.hidden = false;
        cap.textContent = '红色 = 两版相差超过 ' + out.tol + '/255 的像素；底色是旧版的浅灰。按每页 ' +
          out.width + ' 像素宽渲染，最多画前 ' + out.cap + ' 页' +
          (overlapped ? '；其中 ' + overlapped + ' 页两侧尺寸不同，只画了共同可见区' : '') +
          (skipped ? '；' + skipped + ' 页没画成' : '') + '。';
        setStatus('差异图画好了：' + drawn + ' 页' + (skipped ? '，' + skipped + ' 页没画成' : ''));
      }
      logNote(lastDiff.a + ' ↔ ' + lastDiff.b, '两版对比', '看差异图',
        out.done ? (out.pages.length + ' 页') : (out.why || '没画成'), out.done ? 'ok' : 'warn');
    } catch (e) {
      toast('差异图没画成：' + ((e && e.message) || String(e)), true);
      logNote(lastDiff.a + ' ↔ ' + lastDiff.b, '两版对比', '看差异图', (e && e.message) || String(e), 'warn');
    } finally {
      btn.disabled = false;
    }
  }

  async function runDiffUI(a, b) {
    var wantPx = !!($('#diffPixel') && $('#diffPixel').checked);
    setStatus(wantPx ? '正在逐页比较（含像素比对，会慢一些）…' : '正在逐页比较…');
    lastDiff = null;
    if ($('#btnDiffReport')) $('#btnDiffReport').disabled = true;
    if ($('#btnDiffPx')) $('#btnDiffPx').disabled = true;
    if ($('#diffPxBox')) $('#diffPxBox').hidden = true;
    if ($('#diffPxCanvas')) $('#diffPxCanvas').innerHTML = '';
    var bufA = a.buf.slice(0), bufB = b.buf.slice(0);
    var res = await PT.pdf.diff(bufA, bufB, wantPx ? { pixel: true } : null);
    var ul = $('#results');
    ul.innerHTML = '';
    function addLi(label, detail, tone) {
      var li = document.createElement('li');
      li.className = 'drow';
      var nm = document.createElement('span');
      nm.className = 'nm' + (tone ? ' ' + tone : '');
      nm.textContent = label;
      var md = document.createElement('span');
      md.className = 'muted';
      md.textContent = detail || '';
      li.appendChild(nm); li.appendChild(md);
      ul.appendChild(li);
    }
    var counts = res.counts;
    var order = [['same', '一样'], ['sameText', '流变字没变'], ['textMoved', '位置挪了'],
      ['geometry', '版式变了'],
      ['objects', '图/批注变了'], ['text', '文字变了'], ['imageOnly', '图换了'],
      ['unreadable', '读不出'], ['added', '多出页'], ['removed', '少了页'], ['moved', '挪了位置']];
    var parts = order.filter(function (x) { return x[0] === 'same' || counts[x[0]]; })
      .map(function (x) { return x[1] + ' ' + counts[x[0]] + ' 页'; });
    var head = res.same ? (res.verified ? '两版完全一样' : '两版一样（表单读不出，未纳入判断）') : '两版有差别';
    var alignBit = (res.align && (res.align.shifted || res.align.moved))
      ? ' · 已按内容对齐（' + res.align.shifted + ' 页挪位' +
        (res.align.moved ? '、' + res.align.moved + ' 页换序' : '') + '）'
      : '';
    addLi(head + '：' + res.aPages + ' 页 → ' + res.bPages + ' 页', parts.join(' · ') + alignBit,
      res.same ? '' : 'warn');

    var metaBit = res.meta.same ? '文件信息一样' : ('文件信息 ' + res.meta.diffs.length + ' 处不同');
    var olBit = res.outline.same
      ? ('书签一样（' + res.outline.a + ' 条）')
      : ('书签 ' + res.outline.diffs.length + ' 处不同（' + res.outline.a + ' 条 → ' + res.outline.b + ' 条）');
    var fmBit = res.forms.same === null ? '表单读不出，未纳入判断'
      : (res.forms.same ? ('表单一样（' + res.forms.a + ' 个字段）') : ('表单 ' + res.forms.diffs.length + ' 处不同'));
    addLi('整体', metaBit + ' · ' + olBit + ' · ' + fmBit);
    if (res.pixel) {
      addLi('像素比对', diffPixelLine(res.pixel), res.pixel.done ? '' : 'warn');
    }

    var changed = res.pages.filter(function (p) { return p.status !== 'same'; });
    var cap = 100;
    changed.slice(0, cap).forEach(function (ch) {
      var where = '第 ' + ch.page + ' 页';
      if (ch.status === 'moved') where = '旧第 ' + ch.aPage + ' 页 · 新第 ' + ch.bPage + ' 页';
      else if (ch.status === 'added') where = '新第 ' + ch.bPage + ' 页';
      else if (ch.status === 'removed') where = '旧第 ' + ch.aPage + ' 页';
      else if (ch.aPage != null && ch.bPage != null && ch.aPage !== ch.bPage) {
        where = '旧第 ' + ch.aPage + ' 页 · 新第 ' + ch.bPage + ' 页';
      }
      addLi(where + ' · ' + (DIFF_PAGE_LABEL[ch.status] || ch.status),
        diffPageDetail(ch), ch.status === 'unreadable' ? 'warn' : '');
    });
    if (changed.length > cap) {
      addLi('还有 ' + (changed.length - cap) + ' 页变化没展开',
        '前面那行的计数已经算全；要逐页明细可以用命令行的 diff --report。', 'warn');
    }
    res.meta.diffs.forEach(function (d) {
      addLi('文件信息 · ' + (DIFF_META_LABEL[d.key] || d.key),
        '「' + (d.a || '（空）') + '」 → 「' + (d.b || '（空）') + '」');
    });
    res.outline.diffs.forEach(function (d) {
      addLi('书签第 ' + d.at + ' 条',
        (d.a == null ? '（没有）' : d.a) + ' → ' + (d.b == null ? '（没有）' : d.b));
    });
    res.forms.diffs.forEach(function (d) {
      addLi('表单 · ' + (d.side === 'a' ? '只在旧版有' : '只在新版有'), d.field);
    });
    if (res.approx.a || res.approx.b) {
      addLi('注意', '旧版 ' + res.approx.a + ' 页 / 新版 ' + res.approx.b +
        ' 页的字体没有对照表，取字是按 WinAnsi 猜的，可能有误差。', 'warn');
    }

    lastEmitMsg = head + ' · ' + parts.join(' · ');
    setStatus(lastEmitMsg);
    toast(head + '（' + res.aPages + ' → ' + res.bPages + ' 页）');
    logNote(a.name + ' ↔ ' + b.name, '两版对比', res.same ? '两版一样' : '有差别',
      res.aPages + ' 页 → ' + res.bPages + ' 页 · ' + parts.join(' · ') + ' · ' + metaBit + ' · ' + olBit +
      (res.pixel && res.pixel.done ? ' · 像素比过 ' + res.pixel.compare + ' 页（' + res.pixel.changed + ' 页有变化）' : ''),
      res.same ? 'ok' : 'warn');
    /* 差异图只画「像素比对里真变了」的页；没勾像素或纸面没变化时按钮保持不可点 */
    var pxPairs = [];
    if (res.pixel && res.pixel.done) {
      res.pages.forEach(function (p) {
        if (p.status === 'same' || !p.px || !p.px.changed || p.aPage == null || p.bPage == null) return;
        pxPairs.push({ a: p.aPage, b: p.bPage });
      });
    }
    /* 存原件缓冲给差异图用：比对时传的是副本，原件没被 pdf.js 转走 */
    lastDiff = { res: res, a: a.name, b: b.name, aBuf: a.buf, bBuf: b.buf, pxPairs: pxPairs };
    if ($('#btnDiffReport')) $('#btnDiffReport').disabled = false;
    if ($('#btnDiffPx')) $('#btnDiffPx').disabled = !pxPairs.length;
    return [];
  }

  /* ---------------- 运行 ---------------- */
  var searchableDesktopHint = '网页版没有本机 OCR 和系统字体，这个功能要在桌面版用';

  async function run() {
    if (state.busy) return;
    var tab = currentTab();
    if (tab === 'searchable' && !(window.PTNative && PTNative.ocrPdf)) return toast(searchableDesktopHint, true);
    var c = cur();
    var pair = null;
    if (tab === 'diff') {
      pair = diffPair();
      if (!pair) return toast('先在上面选好旧版和新版两份 PDF（只支持读得动的 PDF）', true);
    } else if (tab !== 'merge') {
      if (!c) return toast('请先选择文件', true);
      if (c.err) return toast(c.err, true);
    }
    // 引擎按需加载：开工前把这一步要用的引擎备好；拉不下来就说清楚，别让它变成「点了没反应」
    if (PT.ensureFor) {
      try {
        await PT.ensureFor(tab === 'merge' || tab === 'diff' ? 'pdf' : ((c && c.kind) || 'pdf'));
      } catch (e) {
        return toast((e && e.message) || '引擎没能加载，刷新页面再试', true);
      }
    }
    state.busy = true; $('#btnRun').disabled = true; setBar(0);
    PT.cancel.flag = false; $('#btnStop').hidden = false;
    $('#results').innerHTML = '';
    lastEmitMsg = '';
    lastManifest = null;
    if ($('#manifestBox')) $('#manifestBox').hidden = true;
    var tpl = $('#nameTpl').value || '{name}_{i}';
    var pad = Math.max(1, Math.min(6, parseInt($('#optPad').value, 10) || 2));
    var startIdx = 1;
    var made = [];
    try {
      if (tab === 'split') made = await runSplit(c, tpl, pad, startIdx);
      else if (tab === 'arrange') made = await runArrange(c, tpl, pad);
      else if (tab === 'merge') made = await runMerge();
      else if (tab === 'compress') made = await runCompress(c);
      else if (tab === 'diff') made = await runDiffUI(pair.a, pair.b);
      else if (tab === 'searchable') made = await runSearchable(c);
      // 附件（.txt / 图片）不是拆分产物，别混进「自动校验每份」
      if (tab !== 'compress' && $('#chkValidate').checked && made && made.length) {
        await runValidation(made.filter(function (o) { return !o.extra; }));
      }
      if (tab !== 'compress') setStatus(lastEmitMsg || '完成');
    } catch (e) {
      console.error(e);
      setStatus('');
      var tabName = { split: '拆分', arrange: '整理', merge: '合并', compress: '压缩', diff: '对比', searchable: '扫描件' }[tab] || tab;
      var who = tab === 'diff' && pair ? (pair.a.name + ' ↔ ' + pair.b.name) : (c || {}).name;
      if (e && e.cancelled) {
        setStatus('已停止');
        toast('已停止。改好设置后可以再点一次开始。');
        logNote(who, tabName, '已停止', '中途按了停止，已产出的文件不受影响', 'warn');
      } else {
        toast((e && e.message) || String(e), true);
        logNote(who, tabName, '失败', (e && e.message) || String(e), 'warn');
      }
    } finally {
      state.busy = false; $('#btnRun').disabled = false; $('#btnStop').hidden = true; PT.cancel.flag = false;
    }
  }

  function outMode() {
    var r = $('input[name=out]:checked');
    return r ? r.value : 'zip';
  }

  /* 原文件有密码时，允许另存一份去掉密码的副本（内容已在本机解好） */
  async function savePlainCopy(entry) {
    if (!entry || !entry.buf || !entry.info || !entry.info.crypt) return;
    PT.io.useDir = outMode() === 'dir';
    if (outMode() === 'dir' && !PT.io.nativeWriter && !PT.io.dirHandle) return toast('先点「选择文件夹」，再保存副本', true);
    var base = PT.stripExt(entry.name);
    try {
      var res = await PT.emitOutputs([{ name: base + '_无密码.pdf', data: entry.buf }], base + '_无密码');
      toast(res.kind === 'dir' ? '无密码副本已保存' : '无密码副本已开始下载');
    } catch (e) {
      toast('保存失败：' + ((e && e.message) || String(e)), true);
    }
  }

  var LOCK_LABEL = { aes256: 'AES-256', aes128: 'AES-128', rc4: 'RC4-128' };

  function lockOpts() {
    var box = $('#chkLock');
    if (!box || !box.checked) return null;
    var user = $('#lockUser').value || '';
    var owner = $('#lockOwner').value || '';
    if (!user && !owner) throw new Error('勾了「给 PDF 加密码」，但还没填密码');
    return {
      algorithm: ($('#lockAlg') || {}).value || 'aes256',
      userPassword: user,
      ownerPassword: owner,
      permissions: {
        print: !$('#lockPrint').checked,
        copy: !$('#lockCopy').checked,
        modify: !$('#lockModify').checked
      }
    };
  }

  function syncLockRows() {
    var on = $('#chkLock').checked;
    ['#lockUser', '#lockOwner', '#lockAlg', '#lockCopy', '#lockPrint', '#lockModify'].forEach(function (sel) {
      var el = $(sel);
      if (el) el.disabled = !on;
    });
  }

  /* ---------------- 拆分清单 ---------------- */

  function manifestLabel(m) {
    return m ? (PT.splitModeLabel[m.splitMode] || m.splitMode || '') : '';
  }

  function paintManifest(m) {
    lastManifest = m || null;
    var box = $('#manifestBox');
    if (!box) return;
    if (!lastManifest || !lastManifest.outputs.length) {
      box.hidden = true;
      return;
    }
    var multi = lastManifest.outputs.some(function (o) { return !!o.source; });
    var table = $('#manifestTable');
    table.classList.toggle('show-source', multi);
    var body = $('#manifestBody');
    body.innerHTML = '';
    lastManifest.outputs.forEach(function (o) {
      var tr = document.createElement('tr');
      function cell(text, cls, title) {
        var td = document.createElement('td');
        td.textContent = text == null ? '' : String(text);
        if (cls) td.className = cls;
        if (title) td.title = title;
        tr.appendChild(td);
      }
      cell(o.file, 'mfile', o.file);
      cell(o.pageRange || '—', 'mrange');
      cell(o.pageCount + ' 页', 'mcount');
      cell(o.bookmark || o.section || '—', 'msection', o.bookmark || o.section || '');
      if (multi) cell(o.source || '', 'msource');
      body.appendChild(tr);
    });
    var sum = $('#manifestSum');
    sum.textContent = (multi ? '共 ' + lastManifest.outputs.length + ' 份 · ' : '')
      + '总页数 ' + lastManifest.totalPages + ' · ' + manifestLabel(lastManifest);
    box.hidden = false;
  }

  function downloadManifest() {
    if (!lastManifest) return toast('还没有拆分清单，先完成一次拆分', true);
    try {
      var text = PT.manifestJson(lastManifest);
      PT.downloadBlob(new Blob([text], { type: 'application/json;charset=utf-8' }), 'manifest.json');
      toast('清单已开始下载（manifest.json）');
    } catch (e) {
      failToast(e, '下载清单失败');
    }
  }

  async function emit(outputs, zipBase, extName, note, who, manifest) {
    if (!outputs.length) throw new Error('没有生成任何文件');
    var cap = capOpts(), capRes = null;
    if (cap) {
      setStatus('正在把超过 ' + cap + ' MB 的产物压小…');
      capRes = await PT.pdf.capOutputs(outputs, cap, {}, function (a, b) {
        setBar(b ? (a / b) * 100 : 0);
        setStatus('压小第 ' + a + '/' + b + ' 个文件…');
      });
      logNote(who || zipBase, '体积上限', capRes.over.length ? '有压不完的' : '已达标',
        '每份上限 ' + cap + ' MB · PDF ' + capRes.pdfs + ' 份 · 压小 ' + capRes.capped + ' 份' +
        (capRes.fonted ? ' · 其中 ' + capRes.fonted + ' 份瘦了嵌入字体' : '') +
        (capRes.over.length ? ' · ' + capRes.over.length + ' 份压不下去仍超（' +
          capRes.over.map(function (x) { return x.name; }).join('、') + '）' : ''),
        capRes.over.length ? 'warn' : 'ok');
    }
    var lock = lockOpts();
    var toWrite = outputs, lockCount = 0;
    if (lock) {
      if (!PT.crypt) throw new Error('加密模块没加载，请刷新页面再试');
      toWrite = [];
      for (var i = 0; i < outputs.length; i++) {
        var o = outputs[i];
        if (!o || !o.data || !/\.pdf$/i.test(o.name || '')) { toWrite.push(o); continue; }
        setStatus('正在给「' + o.name + '」加密…');
        var enc = await PT.crypt.encrypt(o.data, lock);
        o.lockSize = enc.bytes.length;
        o.locked = true;
        toWrite.push({ name: o.name, data: enc.bytes });
        lockCount++;
      }
      if (!lockCount) lock = null;
    }
    PT.io.useDir = outMode() === 'dir';
    if (outMode() === 'dir' && !PT.io.nativeWriter && !PT.io.dirHandle) {
      throw new Error('请先点「选择输出文件夹」');
    }
    setStatus('正在写入输出…');
    var res = await PT.emitOutputs(toWrite, zipBase, function (a, b) {
      setBar(b ? (a / b) * 100 : 0);
      setStatus('写出 ' + a + (b > 100 ? '' : '/' + b));
    });
    /* 直接存文件夹时，清单和产物写进同一个子文件夹；ZIP / 单文件下载走结果区的「下载清单」。
       清单写失败不影响已经写好的产物，只提示可以手动下载。 */
    if (manifest && res.kind === 'dir') {
      try {
        var msub = PT.sanitize(zipBase.replace(/\.zip$/i, ''), 60);
        await PT.saveOne(msub + '/manifest.json',
          new TextEncoder().encode(PT.manifestJson(manifest)));
        logNote(who || zipBase, '拆分清单', '已写入',
          msub + '/manifest.json · ' + manifest.outputs.length + ' 份', 'ok');
      } catch (me) {
        toast('产物已写好，但清单没能写进文件夹；可点结果区的「下载清单 (manifest.json)」另存：' +
          ((me && me.message) || String(me)), true);
        logNote(who || zipBase, '拆分清单', '写入失败',
          (me && me.message) || String(me), 'warn');
      }
    }
    // 结果列表
    var ul = $('#results');
    outputs.forEach(function (o) {
      var li = document.createElement('li');
      li.innerHTML = '<span class="nm">' + PT.escapeHtml(o.name) + '</span><span class="muted">' +
        PT.fmtSize(o.lockSize || (o.data ? o.data.length : 0)) + (o.locked ? ' · 已加密' : '') +
        (o.capFrom ? ' · 从 ' + PT.fmtSize(o.capFrom) + ' 压小' : '') + '</span>';
      ul.appendChild(li);
    });
    var msg = res.kind === 'zip' ? ('已打包 ' + res.count + ' 个文件，请在浏览器下载里查看 ZIP')
      : res.kind === 'dir' ? ('已写入 ' + res.count + ' 个文件' + (res.dir ? '到：' + res.dir : ''))
      : ('已生成 ' + res.count + ' 个文件');
    if (lock) msg += ' · PDF 已加打开密码（' + (LOCK_LABEL[lock.algorithm] || lock.algorithm) + '）';
    if (capRes && capRes.pdfs) {
      msg += ' · 每份上限 ' + cap + ' MB：压小 ' + capRes.capped + ' 份';
      if (capRes.over.length) msg += '，' + capRes.over.length + ' 份压不下去（还是超，见留痕）';
    }
    lastEmitMsg = msg;
    logNote(who || zipBase, '产出文件', '已写出',
      res.count + ' 个 · ' + (res.kind === 'zip' ? '打包成 ZIP 下载'
        : res.kind === 'dir' ? '存到文件夹' + (res.dir ? '（' + res.dir + '）' : '') : '一个一个下载') +
      (lock ? ' · 加了打开密码（' + (LOCK_LABEL[lock.algorithm] || lock.algorithm) + '）' : ''), 'ok');
    if (note) {
      setStatus(note + ' · ' + msg);
      toast(note + ' · ' + msg);
    } else {
      setStatus(msg);
      toast(msg);
    }
    if ($('#chkOpen').checked && PT.io.nativeWriter && global.PTNative && PTNative.openPath) {
      try { await PTNative.openPath(res.dir || PT.io.baseDir); } catch (e) {}
    }
    return res;
  }

  function wordErrorText(msg) {
    var s = String(msg || '');
    if (/CLSID|80040154|class factory|Word\.Application|ActiveX|无法创建对象|检索 COM/i.test(s)) {
      return '这台电脑上没找到 Word（或 Word 没装好）。这个功能需要本机安装 Word；没有的话请改用「尽量按页拆」或「按标题拆」。';
    }
    if (/占用|locked|being used|拒绝访问|EBUSY/i.test(s)) return '文件正被 Word 或其他程序占用，请先关掉再试。';
    return s || 'Word 处理失败';
  }

  /* 页角盖章：拆分页和整理产物共用一个开关 */
  function stampOpt(name) {
    if (!$('#chkStamp').checked) return null;
    var o = { pos: $('#stampPos').value };
    if (name) o.name = name;
    return o;
  }

  /* 每份产物的体积上限（MB）：这一行只对 PDF 产出显示，藏起来时按没勾处理。
     数值不合法就抛，在动字节之前拦，别写出半套产物。 */
  function capOpts() {
    var row = $('#rowCap'), chk = $('#chkCap');
    if (!row || !chk || row.hidden || !chk.checked) return null;
    var mb = parseFloat($('#capMB').value);
    if (!isFinite(mb) || mb < 0.2 || mb > 2048) throw new Error('每份上限要填 0.2 到 2048 之间的数（单位 MB）');
    return mb;
  }

  async function runSplit(c, tpl, pad) {
    var opts = collectOpts();
    var batch = $('#chkAllSame').checked && opts.mode !== 'selected';
    var targets = batch ? state.files.filter(function (f) { return f.kind === c.kind && !f.err; }) : [c];
    var all = [];
    var manifests = [];
    for (var t = 0; t < targets.length; t++) {
      PT.checkCancel();
      var e = targets[t];
      await ensureInfo(e);
      if (e.err) { toast(e.name + '：' + e.err, true); continue; }
      setStatus('处理 ' + e.name + ' …');
      var outs;
      if (e.kind === 'pdf') {
        var chunks = await pdfChunks(e, opts, setStatus);
        outs = await PT.pdf.split(e.buf, chunks, {
          password: opts.password,
          stamp: stampOpt(e.name),
          onProgress: function (i, n) { setBar((i / n) * 70 + (t / targets.length) * 20); }
        });
        var names = makeNames(outs, tpl, e.name, 1, pad, 'pdf');
        outs.forEach(function (o, i) { o.name = names[i]; });
        if ($('#chkTxt').checked) {
          setStatus('正在生成文字稿…');
          var tx = await textExtras(e, outs.slice());
          for (var q = 0; q < tx.length; q++) outs.push(tx[q]);
        }
        if ($('#chkImg').checked) {
          var ig = await imageExtras(e);
          for (var w = 0; w < ig.length; w++) outs.push(ig[w]);
        }
      } else if (e.kind === 'docx') {
        if (opts.mode === 'exact_page') {
          if (!window.PTNative || !window.PTNative.wordSplit) {
            throw new Error('这个功能要用电脑上装的 Word，网页版用不了。请打开桌面版，或改用「尽量按页拆」。');
          }
          setStatus('正在把文件交给 Word…');
          var staged = await window.PTNative.stageTempFile(e.name, e.buf);
          setStatus('Word 正在逐页处理，页多时需要等一会儿…');
          var wr;
          try {
            wr = await window.PTNative.wordSplit({ path: staged.path });
          } catch (err) {
            throw new Error(wordErrorText(err && err.message));
          }
          outs = (wr.files || []).map(function (f, i) {
            return { data: f.data, pages: [i + 1], start: i + 1, end: i + 1, total: wr.pages, kind: 'docx' };
          });
          if (!outs.length) throw new Error('Word 没有生成任何文件，请检查原文件是否正常。');
          e.info = e.info || { pageCount: wr.pages };
          e.info.pageCount = wr.pages;
        } else if (opts.mode === 'selected') {
          if (!e.sel || !e.sel.length) throw new Error('还没有勾选段落');
          var groups = await PT.docx.plan(e.info, 'every_block', {});
          var rowsSel = e.sel.slice();
          var info = e.info;
          var sect = info.sectPr ? info.sectPr.cloneNode(true) : null;
          var bodyEl = info.body, docEl = info.doc;
          outs = [];
          var sets = opts.mergeSelected ? [rowsSel] : rowsSel.map(function (x) { return [x]; });
          for (var g = 0; g < sets.length; g++) {
            var set = sets[g];
            var pages = set.map(function (n) { return info.rows[n - 1].page; });
            var rows = set.map(function (n) { return info.rows[n - 1]; });
            while (bodyEl.firstChild) bodyEl.removeChild(bodyEl.firstChild);
            rows.forEach(function (r) {
              var n = r.node.cloneNode(true);
              var lr = n.getElementsByTagNameNS('http://schemas.openxmlformats.org/wordprocessingml/2006/main', 'lastRenderedPageBreak');
              for (var q = lr.length - 1; q >= 0; q--) if (lr[q].parentNode) lr[q].parentNode.removeChild(lr[q]);
              bodyEl.appendChild(n);
            });
            if (sect) bodyEl.appendChild(sect.cloneNode(true));
            var xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n' + new XMLSerializer().serializeToString(docEl.documentElement);
            var bytes = await docxRepack(e.buf, xml);
            outs.push({ data: bytes, pages: pages, start: Math.min.apply(null, pages), end: Math.max.apply(null, pages), total: info.pageCount });
          }
        } else {
          if (opts.mode === 'heading') { /* 标题级别 */ }
          if (opts.mode === 'ranges') opts.rangeGroups = PT.parseRangeGroups(opts.rangesText, e.info.pageCount);
          outs = await PT.docx.split(e.buf, opts.mode, opts, {
            splitAtBreak: opts.splitAtBreak !== false,
            onProgress: function (i, n) { setStatus('生成第 ' + i + '/' + n + ' 个文件…'); setBar((i / n) * 70); }
          });
        }
        var names2 = makeNames(outs, tpl, e.name, 1, pad, 'docx');
        outs.forEach(function (o, i) { o.name = names2[i]; o.total = e.info.pageCount; });
      } else if (e.kind === 'pptx') {
        var chunks2;
        if (opts.mode === 'selected') {
          if (!e.sel || !e.sel.length) throw new Error('还没有勾选幻灯片');
          chunks2 = opts.mergeSelected
            ? [{ pages: e.sel.slice() }]
            : e.sel.map(function (p) { return { pages: [p] }; });
        } else if (opts.mode === 'section') {
          var secs = (e.info.sections || []).slice().sort(function (a, b) { return a.nums[0] - b.nums[0]; });
          if (!secs.length) throw new Error('这份 PPT 没有分节，请换一种拆法（或先在 PowerPoint 里分节）。');
          var covered = {};
          secs.forEach(function (s) { s.nums.forEach(function (n) { covered[n] = true; }); });
          var loose = [];
          for (var q = 1; q <= e.info.count; q++) if (!covered[q]) loose.push(q);
          chunks2 = secs.map(function (s) { return { pages: s.nums.slice(), label: s.name, title: s.name }; });
          if (loose.length) {
            var looseChunk = { pages: loose, label: '未分节', title: '未分节' };
            if (loose[0] === 1) chunks2.unshift(looseChunk); else chunks2.push(looseChunk);
          }
        } else {
          chunks2 = PT.buildChunks(opts.mode, opts, e.info.count);
        }
        outs = await PT.pptx.split(e.buf, chunks2, {
          onProgress: function (i, n) { setStatus('生成第 ' + i + '/' + n + ' 个文件…'); setBar((i / n) * 70); }
        });
        var names3 = makeNames(outs, tpl, e.name, 1, pad, 'pptx');
        outs.forEach(function (o, i) { o.name = names3[i]; o.total = e.info.count; });
      }
      outs.forEach(function (o) { o.kind = e.kind; });
      manifests.push(PT.buildManifest({
        source: e.name,
        splitMode: opts.mode,
        totalPages: e.kind === 'docx' ? (e.info.pageCount || 0) : (e.info.count || 0),
        outputs: outs,
        kind: e.kind
      }));
      all = all.concat(outs || []);
    }
    if (!all.length) throw new Error('没有生成任何文件');
    var zipBase = PT.stripExt(c.name) + '_拆分' + (all.length > 1 ? '_' + all.length + '份' : '');
    var manifest = PT.mergeManifests(manifests);
    await emit(all, zipBase, '', '', targets.length > 1 ? c.name + ' 等 ' + targets.length + ' 份' : c.name, manifest);
    paintManifest(manifest);
    return all;
  }

  async function docxRepack(buf, documentXml) {
    var z = await JSZip.loadAsync(buf);
    z.file('word/document.xml', documentXml);
    return await z.generateAsync({
      type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 },
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    });
  }

  async function runArrange(c, tpl, pad) {
    if (!orgLike(c.kind)) throw new Error('页面整理只对 PDF 和 PPT 有效。Word 文件请在「拆分」页选「按标题拆」。');
    var org = ensureOrg(c);
    if (!org.items.length) throw new Error('没有页面可以生成');
    var outs;
    if (c.kind === 'pdf') {
      var foreign = org.items.some(function (it) { return it.file != null; });
      setStatus('正在生成…');
      if (!foreign) {
        var order = org.items.map(function (it) {
          if (it.blank) return { blank: [it.w || 595.28, it.h || 841.79] };
          return { page: it.src - 1, rotate: it.rot != null ? it.rot : null,
                   crop: it.crop ? rotMargins(it.crop, it.rot) : null };
        });
        var res = await PT.pdf.rearrange(c.buf, order, { stamp: stampOpt(c.name) });
        outs = [{ data: res.data, kind: 'pdf', pages: PT.rangeToArray(1, org.items.length) }];
      } else {
        var items = org.items.map(function (it) {
          if (it.blank) return { blank: [it.w || 595.28, it.h || 841.79] };
          var e = it.file != null ? fileById(it.file) : c;
          return { bytes: e.buf, name: PT.stripExt(e.name), full: e.name, page: it.src,
                   rotate: it.rot != null ? it.rot : null, crop: it.crop ? rotMargins(it.crop, it.rot) : null };
        });
        var res2 = await PT.pdf.arrangeMulti(items, { stamp: stampOpt() });
        outs = [{ data: res2.data, kind: 'pdf', pages: PT.rangeToArray(1, org.items.length) }];
      }
      outs[0].name = PT.renderName(tpl, {
        name: PT.stripExt(c.name), i: 1, pad: pad,
        start: 1, end: org.items.length, total: c.info.count, title: '整理'
      }) + '.pdf';
    } else {
      var items = org.items.map(function (it) {
        var e = it.file != null ? fileById(it.file) : c;
        return { bytes: e.buf, page: it.src };
      });
      setStatus('正在生成…');
      var data = await PT.pptx.arrangeMulti(items, {
        onProgress: function (i, n) { setBar((i / n) * 80); }
      });
      outs = [{ data: data, kind: 'pptx', pages: PT.rangeToArray(1, org.items.length) }];
      outs[0].name = PT.renderName(tpl, {
        name: PT.stripExt(c.name), i: 1, pad: pad,
        start: 1, end: org.items.length, total: c.info.count, title: '整理'
      }) + '.pptx';
    }
    await emit(outs, PT.stripExt(c.name) + '_整理', '', '', c.name);
    return outs;
  }

  /* ---------------- 压缩 ---------------- */
  function skipText(st) {
    var parts = [];
    Object.keys((st && st.skipped) || {}).forEach(function (k) {
      if (k === '太小，不值得压') return;
      parts.push({ k: k, n: st.skipped[k] });
    });
    parts.sort(function (a, b) { return b.n - a.n; });
    if (!parts.length) return '';
    return '；另有 ' + parts.slice(0, 2).map(function (p) { return p.k + ' ' + p.n + ' 张'; }).join('、') + '没动';
  }

  async function runCompress(c) {
    if (c.kind !== 'pdf') throw new Error('压缩只对 PDF 有效。Word / PPT 请先在 Office 里「另存为 PDF」再压。');
    var targetMB = parseFloat($('#cmpTarget').value);
    var dpi = parseInt($('#cmpDpi').value, 10) || 150;
    var q = parseFloat($('#cmpQ').value) || 0.72;
    var useTarget = isFinite(targetMB) && targetMB > 0;
    var wantFont = !$('#chkSubset') || $('#chkSubset').checked;
    setStatus('正在找出这份文件里的图片…');
    var res;
    if (useTarget) {
      res = await PT.pdf.compressToSize(c.buf, targetMB, { maxDpi: dpi, quality: q, subsetFonts: wantFont }, function (a, b, n) {
        setBar(b ? (a / b) * 80 : 0);
        setStatus('第 ' + (n || 1) + ' 遍试压：' + a + '/' + b + ' 张图');
      });
    } else {
      res = await PT.pdf.compress(c.buf, { maxDpi: dpi, quality: q }, function (a, b) {
        setBar(b ? (a / b) * 80 : 0);
        setStatus('正在重压图片 ' + a + '/' + b);
      });
      if (wantFont) {
        setStatus('正在瘦嵌入的字体…');
        var fr = await PT.pdf.subsetFonts(res.bytes, {}, function (a, b) {
          setBar(b ? 80 + (a / b) * 8 : 80);
        });
        if (fr && !fr.unchanged) { res.bytes = fr.bytes; res.font = fr.stats; }
      }
    }
    var st = res.stats || { skipped: {} };
    if (!st.images && !res.font) throw new Error('这份 PDF 里没有内嵌图片（整份都是文字和线条），嵌入的字体也没得瘦，没有能压小的地方。');
    if (!res.bytes || res.bytes.length >= c.buf.byteLength) {
      throw new Error('没有变小，就不给你存一份一样的了。' + skipText(st) +
        '想再小，可以先用「页面整理」删掉不要的页，或把扫描笔数调低后重扫。');
    }
    var outName = PT.stripExt(c.name) + '_压缩.pdf';
    var outs = [{ name: outName, data: res.bytes, kind: 'pdf', pages: PT.rangeToArray(1, c.info.count) }];
    var note = PT.fmtSize(c.size) + ' → ' + PT.fmtSize(res.bytes.length) + '，重压了 ' + st.replaced + ' 张图' +
      (res.font ? '，字体从 ' + PT.fmtSize(res.font.beforeBytes) + ' 瘦到 ' + PT.fmtSize(res.font.afterBytes) : '') +
      skipText(st);
    if (useTarget) {
      note += res.ok ? '；已达到 ' + targetMB + ' MB 目标' : '；只压到这么大，没达到 ' + targetMB + ' MB';
    }
    setBar(88);
    await emit(outs, PT.stripExt(c.name) + '_压缩', 'pdf', note, c.name);
    return outs;
  }

  /* ---------------- 扫描件转可搜索 PDF ---------------- */
  var searchableFont;

  function detectSearchableFont() {
    return PTNative.cjkFont().catch(function (e) { return { why: e.message }; });
  }

  function searchableFontError(font) {
    var why = (font && font.why || '原因未知').replace('，请用 --font 指定一个 .ttf', '');
    return '没找到可嵌入的中文字体：' + why + '；请装一个 TTF 中文字体或反馈';
  }

  async function prepareSearchable(refreshFont) {
    var native = !!(window.PTNative && PTNative.ocrPdf);
    var info = $('#tlInfo'), fontInfo = $('#tlFontInfo'), c = cur();
    $('#tlOptions').hidden = !native;
    $('#tlFontRefresh').hidden = !native;
    var pdf = c && c.kind === 'pdf';
    var summary = pdf && c.info ? c.info.count + ' 页 · ' + PT.fmtSize(c.size)
      : pdf ? c.err || '正在读取…' : '先添加一份 PDF';
    info.textContent = summary;
    if (!native) { fontInfo.textContent = searchableDesktopHint; return; }

    if (pdf && c.pdfDoc && c.info.count) {
      // 只抽查首页，避免打开面板时遍历长文档。实际跳过哪些页由引擎判断。
      PT.pdfjs.pageText(c.pdfDoc, 1).then(function (content) {
        if (cur() !== c || currentTab() !== 'searchable') return;
        info.textContent = summary + (content.trim() ? ' · 首页已有可提取文字' : ' · 首页未检测到文字层');
      }).catch(function () { /* 抽查失败时仍保留页数和大小 */ });
    }
    if (refreshFont || !searchableFont) {
      fontInfo.textContent = '正在检测本机可嵌入的中文字体…';
      searchableFont = detectSearchableFont();
    }
    var pending = searchableFont;
    var font = await pending;
    if (pending !== searchableFont) return;
    fontInfo.textContent = font && font.path ? font.name + '（' + PT.fmtSize(font.bytes.byteLength) + '，系统字体）'
      : searchableFontError(font);
  }

  async function runSearchable(c) {
    if (!(window.PTNative && PTNative.ocrPdf)) throw new Error(searchableDesktopHint);
    if (!c || c.kind !== 'pdf') throw new Error('扫描件功能只支持 PDF，请添加一份 PDF。');
    await ensureInfo(c);
    if (c.err) throw new Error(c.err);
    var dpi = parseInt($('#tlDpi').value, 10) || 200;
    var raw = $('#tlPages').value.trim(), total = c.info.count;
    var pageRange = { start: 1, end: total };
    if (raw) {
      var selected = PT.parsePageSpec(raw, total).sort(function (a, b) { return a - b; });
      if (!selected.length || !selected.every(function (page, i) { return page === selected[0] + i; })) {
        throw new Error('页码范围目前只支持连续区间（如 3-9）');
      }
      pageRange = { start: selected[0], end: selected[selected.length - 1] };
    }

    var skipText = $('#tlSkipText').checked;
    var font = await detectSearchableFont();
    if (!font || !font.path) throw new Error(searchableFontError(font));
    PT.checkCancel();
    var totalPages = pageRange.end - pageRange.start + 1;
    var off = PTNative.onOcrPdfProgress(function (p) {
      if (PT.cancel.flag) return;
      setBar(Math.min(70, (p.page - pageRange.start + 1) / totalPages * 70));
      setStatus('正在识别第 ' + p.page + ' 页…');
    });
    var ocr;
    try {
      setStatus('正在识别扫描件（本机 OCR，离线）…');
      ocr = await PTNative.ocrPdf({ data: new Uint8Array(c.buf), dpi: dpi, pageRange: pageRange });
    } finally { off(); }
    PT.checkCancel();

    var pages = PT.pdf.ocrToDisplayPages(ocr.pages);
    setBar(78);
    setStatus('正在把文字写回页面（文字层不可见）…');
    var res = await PT.pdf.addTextLayer(c.buf, {
      pages: pages, fontBytes: new Uint8Array(font.bytes), fontName: font.name, skipPagesWithText: skipText
    });
    if (!res.pages) throw new Error('没有可处理的页：' + (res.skipped.length ? res.skipped[0].why : '没有识别到文字'));
    PT.checkCancel();
    var base = PT.stripExt(c.name) + '_可搜索';
    // 整份 PDF 都会另存，校验文字时抽查实际写入的页，因为首页可能不在所选范围内。
    var outs = [{ name: base + '.pdf', data: res.bytes, kind: 'pdf', pages: PT.rangeToArray(1, total),
      textPage: res.pagesDrawn[0].page }];
    var note = '识别了 ' + res.pages + ' 页、写回 ' + res.lines + ' 行 ' + res.chars + ' 字；文字层不可见，页面像素不变；嵌入字体 ' +
      (res.font.name || font.name) + ' ' + PT.fmtSize(res.font.bytes) +
      (res.skipped.length ? '；跳过 ' + res.skipped.length + ' 页（' + res.skipped[0].why + '）' : '');
    setBar(90);
    await emit(outs, base, 'pdf', note, c.name);
    lastEmitMsg = note + ' · ' + lastEmitMsg;
    logNote(c.name, '扫描件', '写回文字层', res.pages + ' 页 / ' + res.lines + ' 行 / ' + res.chars + ' 字', 'ok');
    return outs;
  }

  async function runMerge() {
    var pdfs = mergePdfs();
    if (pdfs.length < 2) throw new Error('合并至少要 2 个 PDF。现在只有 ' + pdfs.length + ' 个，请再添加一个。');
    setStatus('正在合并 ' + pdfs.length + ' 个文件…');
    var items = [];
    var expCount = 0;
    for (var i = 0; i < pdfs.length; i++) {
      PT.checkCancel();
      await ensureInfo(pdfs[i]);
      if (pdfs[i].err) throw new Error(pdfs[i].name + '：' + pdfs[i].err);
      var total = pdfs[i].info.count;
      expCount += total;
      var txt = (pdfs[i].mergeRange || '').trim();
      var pages = null;
      if (txt) {
        var groups;
        try { groups = PT.parseRangeGroups(txt, total); }
        catch (e) { throw new Error('「' + pdfs[i].name + '」的页码填得不对：' + e.message); }
        pages = [];
        groups.forEach(function (g) {
          g.forEach(function (p) { if (pages.indexOf(p) < 0) pages.push(p); });
        });
        if (!pages.length) throw new Error('「' + pdfs[i].name + '」里没有这些页（它一共 ' + total + ' 页），请改一下或留空。');
        expCount += pages.length - total;
      }
      items.push({ bytes: pdfs[i].buf, pages: pages, title: PT.stripExt(pdfs[i].name) });
    }
    var bm = ($('#mergeBm') || {}).value || 'file';
    var res = await PT.pdf.merge(items, {
      bookmarkMode: bm,
      onProgress: function (a, b) { setBar((a / b) * 80); }
    });
    var name = '合并_' + new Date().toISOString().slice(0, 10) + '.pdf';
    var one = [{ name: name, data: res.data, kind: 'pdf', pages: PT.rangeToArray(1, expCount) }];
    await emit(one, '合并结果', '', '', '合并 ' + items.length + ' 份');
    return one;
  }

  /* ---------------- 拆分后校验 ---------------- */
  var lastValReport = null;

  async function exportValidation(report) {
    report = report || lastValReport;
    if (!report) return toast('先跑一次校验，再导出清单', true);
    var name = '校验清单_' + new Date().toISOString().slice(0, 10) + '.csv';
    try {
      var bytes = new TextEncoder().encode(validationCsv(report));
      var res = await PT.emitOutputs([{ name: name, data: bytes }], '校验清单');
      toast(res.kind === 'dir' ? '校验清单已保存到输出文件夹' : '校验清单已开始下载');
    } catch (e) {
      failToast(e, '导出失败');
    }
  }

  async function runValidation(outputs) {
    var box = $('#valBox'), ul = $('#valList');
    box.hidden = false; ul.innerHTML = '';
    $('#valSum').textContent = '';
    $('#btnValExport').hidden = true;
    var rep = await PT.validate.runAll(outputs, function (i, n) {
      setBar(Math.round(i / n * 100));
      setStatus('校验 ' + i + '/' + n + ' …');
    });
    lastValReport = rep;
    $('#btnValExport').hidden = false;
    setBar(0);
    rep.rows.forEach(function (r) {
      var li = document.createElement('li');
      li.innerHTML =
        '<span class="vmark ' + (r.ok ? 'ok' : 'bad') + '">' + (r.ok ? '✓' : '⚠') + '</span>' +
        '<span class="nm">' + PT.escapeHtml(r.name) + '</span>' +
        '<span class="muted">' + PT.escapeHtml(r.note) + '</span>' +
        (r.ok ? '' : '<span class="warn">' + PT.escapeHtml(r.problems.join('；')) + '</span>');
      ul.appendChild(li);
    });
    $('#valSum').textContent = '共 ' + rep.total + ' 份：' + (rep.total - rep.failed) + ' 份通过' +
      (rep.failed ? '，' + rep.failed + ' 份有问题' : '');
    var bad = rep.rows.filter(function (r) { return !r.ok; });
    logNote((cur() || {}).name || '产物', '自动校验', rep.failed ? rep.failed + ' 份有问题' : '全部通过',
      '共 ' + rep.total + ' 份' + (bad.length ? '：' + bad.slice(0, 3).map(function (r) { return r.name + '（' + r.problems.join('；') + '）'; }).join(' / ') : ''),
      rep.failed ? 'warn' : 'ok');
    if (rep.failed) toast('校验完成：' + rep.failed + ' 份有问题，看下面的列表', true);
    else toast('校验完成：' + rep.total + ' 份全部通过');
  }

  /* ---------------- 按需界面模块：公共出口 / 加载 / 同名入口 ----------------
     附件、水印、页码、转方向、拼图、表单这六块，只有点开对应面板时才需要执行，
     所以代码在 web/js/ui-*.js，由 index.html 的 data-pt-src 占位登记。
     这里保留原来的函数名当入口：第一次点的时候先按组取那一份（PT.ensureGroup，
     和引擎用的是同一个加载器），取回来再转给它。单文件构建把同一批占位填成内联
     代码，file:// 双击不需要任何网络请求。
     模块从 PT.app 取首屏的公共工具，读写同一份状态，不另造一套。 */
  var UI_GROUPS = { att: 'ui-att', pdfops: 'ui-pdfops', form: 'ui-form' };
  var uiReady = {}, PTAPP = (PT.app = PT.app || {});

  PTAPP.uiState = UISTATE;
  PTAPP.$ = $;
  PTAPP.$$ = $$;
  PTAPP.cur = cur;
  PTAPP.pageList = pageList;
  PTAPP.checkSource = checkSource;
  PTAPP.toast = toast;
  PTAPP.failToast = failToast;
  PTAPP.logNote = logNote;

  function uiModule(name) {
    if (uiReady[name]) return uiReady[name];
    var mod = PT.ui && PT.ui[name];
    if (mod) { uiReady[name] = Promise.resolve(mod); return uiReady[name]; }
    var group = UI_GROUPS[name];
    if (!group) return Promise.reject(new Error('没有这个界面模块：' + name));
    var p = PT.ensureGroup(group).then(function () {
      var m = PT.ui && PT.ui[name];
      if (!m) throw new Error('界面模块没登记：' + name + '（' + group + '）');
      return m;
    });
    uiReady[name] = p;
    p.catch(function () { uiReady[name] = null; });   // 加载失败允许重试
    return p;
  }

  function uiCall(name, fn, arg) {
    var mod = null;
    return uiModule(name).then(function (m) {
      mod = m;
      return m[fn](arg);
    }).catch(function (e) {
      /* 加载失败说「打不开」，模块里抛出来的说「没做完」，别把两种原因混在一起 */
      failToast(e, mod ? '这个面板没能做完' : '面板没能打开');
    });
  }

  function openAtts() { return uiCall('att', 'open'); }
  function exportAtts() { return uiCall('att', 'exportAll'); }
  function runAttDelete(all) { return uiCall('att', 'remove', all); }

  function openMarkBox() { return uiCall('pdfops', 'openMark'); }
  function runWatermark() { return uiCall('pdfops', 'runMark'); }
  function wmPickFile(f) { return uiCall('pdfops', 'pickWm', f); }
  function syncWmPos() { return uiCall('pdfops', 'syncWmPos'); }
  function syncWmKind() { return uiCall('pdfops', 'syncWmKind'); }
  function openPnBox() { return uiCall('pdfops', 'openPn'); }
  function runPagenum() { return uiCall('pdfops', 'runPn'); }
  function openRotBox() { return uiCall('pdfops', 'openRot'); }
  function runRotate() { return uiCall('pdfops', 'runRot'); }
  function openNupBox() { return uiCall('pdfops', 'openNup'); }
  function runNup() { return uiCall('pdfops', 'runNup'); }
  function syncNupBooklet() { return uiCall('pdfops', 'syncNupBooklet'); }
  function syncNupOutline() { return uiCall('pdfops', 'syncNupOutline'); }

  function openFormBox() { return uiCall('form', 'open'); }
  function reloadForm() { return uiCall('form', 'reload'); }
  function runFillForm() { return uiCall('form', 'fill'); }
  function runFlattenForm() { return uiCall('form', 'flatten'); }
  function exportForm() { return uiCall('form', 'exportCsv'); }

  /* ---------------- 事件绑定 ---------------- */
  function init() {
    if (window.pdfjsLib) {
      var inline = document.querySelector('meta[name="pt-inline"]');
      var isInline = inline && inline.getAttribute('content') === '1';
      if (!isInline) pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
      PT.initPdfjs(window.pdfjsLib);
    }
    if (window.PTNative) {
      var platformNames = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
      $('#formTag').textContent = '桌面版' + (platformNames[window.PTNative.platform] ? ' · ' + platformNames[window.PTNative.platform] : '');
      if (window.PTNative.writeFile) {
        PT.io.nativeWriter = function (rel, data) { return window.PTNative.writeFile(rel, data); };
        var dirRadio = $('input[name=out][value=dir]');
        if (dirRadio) dirRadio.checked = true;
      }
    }
    PT.io.useDir = outMode() === 'dir';
    if (!window.PTNative && /^https?:$/.test(window.location.protocol)) {
      $('#formTag').textContent = '在线版 · 本地处理';
      $('#downloadApp').hidden = false;
    }

    // 拖放
    var drop = $('#drop');
    ['dragenter', 'dragover'].forEach(function (ev) {
      drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add('over'); });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove('over'); });
    });
    drop.addEventListener('drop', function (e) {
      e.preventDefault();
      addFiles(e.dataTransfer.files);
    });
    document.addEventListener('dragover', function (e) { e.preventDefault(); });
    document.addEventListener('drop', function (e) { e.preventDefault(); });

    $('#btnPick').addEventListener('click', function () { $('#fileInput').click(); });
    $('#fileInput').addEventListener('change', function (e) { addFiles(e.target.files); e.target.value = ''; });
    $('#btnPickFolder').addEventListener('click', function () { $('#dirInput').click(); });
    $('#dirInput').addEventListener('change', function (e) { addFiles(e.target.files); e.target.value = ''; });
    $('#btnClear').addEventListener('click', function () {
      state.files = []; state.cur = -1; state.sel = [];
      $('#workbench').hidden = true;
      $('#filesSection').hidden = false;
      $('#preview').innerHTML = '';
      $('#docInfo').innerHTML = '';
      $('#chkBox').hidden = true;
      $('#metaBox').hidden = true;
      $('#attBox').hidden = true;
      $('#markBox').hidden = true;
      $('#pnBox').hidden = true;
      $('#rotBox').hidden = true;
      UISTATE.mark = null; UISTATE.pn = null; UISTATE.rot = null; UISTATE.form = null; lastDiff = null; UISTATE.att = null; metaOwner = null;
      if ($('#btnDiffReport')) $('#btnDiffReport').disabled = true;
      if ($('#btnDiffPx')) $('#btnDiffPx').disabled = true;
      if ($('#diffPxBox')) $('#diffPxBox').hidden = true;
      if ($('#diffPxCanvas')) $('#diffPxCanvas').innerHTML = '';
      if (UISTATE.wmImage && UISTATE.wmImage.url) URL.revokeObjectURL(UISTATE.wmImage.url);
      UISTATE.wmImage = null;
      $('#results').innerHTML = '';
      lastManifest = null;
      if ($('#manifestBox')) $('#manifestBox').hidden = true;
      setStatus('');
      setBar(0);
      renderFileList();
    });

    $$('.tab').forEach(function (b) {
      b.addEventListener('click', function () { switchTab(b.getAttribute('data-tab')); });
    });
    $('#diffA').addEventListener('change', function () { diffPicked.a = true; updateDiffInfo(); });
    $('#diffB').addEventListener('change', function () { diffPicked.b = true; updateDiffInfo(); });
    $('#btnDiffSwap').addEventListener('click', function () {
      var t = $('#diffA').value;
      $('#diffA').value = $('#diffB').value;
      $('#diffB').value = t;
      diffPicked.a = diffPicked.b = true;
      updateDiffInfo();
    });
    $('#btnDiffReport').addEventListener('click', exportDiffReport);
    $('#btnDiffPx').addEventListener('click', showDiffPaint);
    $('#btnDiffPxClose').addEventListener('click', function () { $('#diffPxBox').hidden = true; });
    $('#mode').addEventListener('change', function () { toggleModeRows(); });
    $('#chkLock').addEventListener('change', syncLockRows);
    syncLockRows();
    $('#cmpTarget').addEventListener('input', renderCmpInfo);
    $('#btnSelAll').addEventListener('click', function () { bulkSelect('all'); });
    $('#btnSelNone').addEventListener('click', function () { bulkSelect('none'); });
    $('#btnSelInv').addEventListener('click', function () { bulkSelect('inv'); });
    $('#btnSelOdd').addEventListener('click', function () { bulkSelect('odd'); });
    $('#btnSelEven').addEventListener('click', function () { bulkSelect('even'); });

    $('#btnRun').addEventListener('click', run);
    $('#btnManifest').addEventListener('click', downloadManifest);
    $('#docInfo').addEventListener('click', function (e) {
      if (!e.target) return;
      if (e.target.id === 'btnSavePlain') savePlainCopy(cur());
      if (e.target.id === 'btnAtts') openAtts();
      if (e.target.id === 'btnCheckFile') runCheck();
      if (e.target.id === 'btnCleanMeta') openMetaBox();
      if (e.target.id === 'btnFillForm') openFormBox();
      if (e.target.id === 'btnWatermark') openMarkBox();
      if (e.target.id === 'btnPagenum') openPnBox();
      if (e.target.id === 'btnRotate') openRotBox();
      if (e.target.id === 'btnNup') openNupBox();
    });
    $('#btnWmRun').addEventListener('click', runWatermark);
    $('#btnAttAll').addEventListener('click', exportAtts);
    $('#btnAttDel').addEventListener('click', function () { runAttDelete(false); });
    $('#btnAttDelAll').addEventListener('click', function () { runAttDelete(true); });
    $('#btnAttClose').addEventListener('click', function () {
      UISTATE.att = null;
      $('#attBox').hidden = true;
    });
    $('#btnMarkClose').addEventListener('click', function () {
      UISTATE.mark = null;
      $('#markBox').hidden = true;
    });
    $('#btnPnRun').addEventListener('click', runPagenum);
    $('#btnPnClose').addEventListener('click', function () {
      UISTATE.pn = null;
      $('#pnBox').hidden = true;
    });
    $('#btnRotRun').addEventListener('click', runRotate);
    $('#btnRotClose').addEventListener('click', function () {
      UISTATE.rot = null;
      $('#rotBox').hidden = true;
    });
    $('#btnNupRun').addEventListener('click', runNup);
    $('#btnNupClose').addEventListener('click', function () {
      UISTATE.nup = null;
      $('#nupBox').hidden = true;
    });
    $('#nupSheet').addEventListener('change', function () {
      var cus = this.value === 'custom';
      $('#labNupW').hidden = $('#nupW').hidden = !cus;
      $('#labNupH').hidden = $('#nupH').hidden = !cus;
    });
    $('#nupBooklet').addEventListener('change', syncNupBooklet);
    $('#nupOutline').addEventListener('change', syncNupOutline);
    $$('input[name=wmstyle]').forEach(function (r) {
      r.addEventListener('change', syncWmPos);
    });
    $$('input[name=wmkind]').forEach(function (r) {
      r.addEventListener('change', syncWmKind);
    });
    $('#btnWmPick').addEventListener('click', function () { $('#wmImage').click(); });
    $('#wmImage').addEventListener('change', function (e) {
      wmPickFile(e.target.files && e.target.files[0]);
      e.target.value = '';
    });
    $('#btnMetaRun').addEventListener('click', runMetaClean);
    $('#btnAreaAdd').addEventListener('click', areaAdd);
    $('#redactAreaList').addEventListener('click', function (e) {
      var i = e.target && e.target.getAttribute ? e.target.getAttribute('data-arearm') : null;
      if (i == null) return;
      redactAreas.splice(Number(i), 1);
      paintAreas();
    });
    $('#btnMetaExport').addEventListener('click', exportMeta);
    $('#btnMetaClose').addEventListener('click', function () { $('#metaBox').hidden = true; metaOwner = null; });
    $('#btnFormRun').addEventListener('click', runFillForm);
    $('#btnFormFlat').addEventListener('click', runFlattenForm);
    $('#btnFormReload').addEventListener('click', reloadForm);
    $('#btnFormExport').addEventListener('click', exportForm);
    $('#btnFormClose').addEventListener('click', function () {
      UISTATE.form = null;
      $('#formBox').hidden = true;
    });
    $('#btnChkClose').addEventListener('click', function () {
      lastChk = null;
      $('#chkBox').hidden = true;
    });
    $('#btnChkExport').addEventListener('click', exportCheck);
    $('#btnStop').addEventListener('click', function () {
      PT.cancel.flag = true;
      setStatus('正在停止…');
    });
    $('#btnPickDir').addEventListener('click', async function () {
      try {
        var name = await PT.pickDirectory();
        $('#dirLabel').textContent = name || '未选择';
        $$('input[name=out]').forEach(function (r) { if (r.value === 'dir') r.checked = true; });
        PT.io.useDir = true;
      } catch (e) { toast((e && e.message) || String(e), true); }
    });
    $$('input[name=out]').forEach(function (r) {
      r.addEventListener('change', function () {
        PT.io.useDir = outMode() === 'dir';
        if (r.value === 'dir' && !PT.io.dirHandle && !PT.io.nativeWriter) $('#btnPickDir').click();
      });
    });

    $('#btnOrgLeft').addEventListener('click', function () { orgMoveSel(-1); });
    $('#btnOrgRight').addEventListener('click', function () { orgMoveSel(1); });
    $('#btnOrgRotL').addEventListener('click', function () { orgRotSel(-90); });
    $('#btnOrgRotR').addEventListener('click', function () { orgRotSel(90); });
    $('#btnOrgDup').addEventListener('click', orgDupSel);
    $('#btnOrgBlank').addEventListener('click', function () { orgInsertBlank(); });
    $('#btnOrgDel').addEventListener('click', orgDelSel);
    $('#btnCropApply').addEventListener('click', orgCropApply);
    $('#btnCropAuto').addEventListener('click', function () { orgCropAuto(); });
    $('#btnCropClear').addEventListener('click', orgCropClear);
    $('#btnOrgUndo').addEventListener('click', orgUndo);
    $('#btnOrgRedo').addEventListener('click', orgRedo);
    $('#btnOrgSelAll').addEventListener('click', orgSelectAll);
    $('#btnOrgSelNone').addEventListener('click', function () {
      var c = cur(); if (!c || !c.org) return;
      c.org.selIdx = []; paintOrgSel();
    });
    $('#btnOrgFindBlank').addEventListener('click', function () { orgFindBlanks(); });
    $('#btnOrgReset').addEventListener('click', orgReset);
    $('#btnOrgInsert').addEventListener('click', function () {
      var f = $('#orgInsertFile');
      orgInsertFrom(f.value, $('#orgInsertRange').value.trim());
    });
    $('#btnMergeAdd').addEventListener('click', function () { $('#fileInput').click(); });
    $('#tlFontRefresh').addEventListener('click', function () { prepareSearchable(true); });
    $('#btnValExport').addEventListener('click', exportValidation);

    $('#btnLog').addEventListener('click', function () {
      $('#logBox').hidden = !$('#logBox').hidden;
      paintLog();
      $('#logBox').scrollIntoView({ block: 'nearest' });
    });
    $('#btnLogClose').addEventListener('click', function () { $('#logBox').hidden = true; });
    $('#btnLogExport').addEventListener('click', exportLog);
    paintLog();

    $('#btnHelp').addEventListener('click', function () {
      var h = $('#helpBox');
      h.open = !h.open;
      h.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });

    document.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); run(); return; }
      var tag = (e.target && e.target.tagName) || '';
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag)) return;
      if (currentTab() !== 'arrange') return;
      var c = cur();
      if (!c || !c.org || !orgLike(c.kind)) return;
      if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault();
        if (e.shiftKey) orgRedo(); else orgUndo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')) { e.preventDefault(); orgRedo(); return; }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'a' || e.key === 'A')) { e.preventDefault(); orgSelectAll(); return; }
      if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); orgDelSel(); return; }
      if (e.key === 'ArrowLeft') { e.preventDefault(); orgMoveSel(-1); return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); orgMoveSel(1); return; }
      if (e.key === 'Escape') { c.org.selIdx = []; paintOrgSel(); }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.__PT_APP__ = {
    state: state, addFiles: addFiles, runSplit: runSplit, run: run,
    switchTab: switchTab, renderOrg: renderOrg, removeFileAt: removeFileAt,
    prepareSearchable: prepareSearchable, runSearchable: runSearchable,
    exportValidation: exportValidation,
    audit: audit, logNote: logNote, logCsv: logCsv, exportLog: exportLog,
    org: {
      items: function () { var c = cur(); return c && c.org ? c.org.items : null; },
      sel: function (list) {
        var c = cur(); if (!c || !c.org) return;
        c.org.selIdx = (list || []).slice(); paintOrgSel();
      },
      move: function (froms, at) { orgDragFrom = (froms || []).slice(); orgDropIdx = at; doOrgDrop(); },
      left: function () { orgMoveSel(-1); },
      right: function () { orgMoveSel(1); },
      del: orgDelSel, dup: orgDupSel, rot: orgRotSel,
      cropApply: orgCropApply, cropAuto: function () { return orgCropAuto(); }, cropClear: orgCropClear,
      blank: function () { return orgInsertBlank(); },
      undo: orgUndo, redo: orgRedo, reset: orgReset, selectAll: orgSelectAll,
      findBlanks: function () { return orgFindBlanks(); },
      insertFrom: function (id, rangeText) { return orgInsertFrom(id, rangeText); }
    }
  };
})();
