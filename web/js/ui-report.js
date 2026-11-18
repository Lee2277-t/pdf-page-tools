/* 界面报告格式化：只接收数据并返回文字 / CSV，不访问 DOM。 */
(function (global) {
  'use strict';
  var PT = (global.PT = global.PT || {});

  function csvCell(v) {
    var s = v == null ? '' : String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function validationCsv(rep) {
    var kinds = { pdf: 'PDF', docx: 'Word', pptx: 'PPT' };
    var head = ['文件名', '格式', '大小(KB)', '页数', '预期页数', '文字层', '媒体数', '段落数', '结果', '问题'];
    var lines = [head.map(csvCell).join(',')];
    rep.rows.forEach(function (r) {
      lines.push([
        r.name, kinds[r.kind] || r.kind, (r.size / 1024).toFixed(1),
        r.pages == null ? '' : r.pages, r.expectPages == null ? '' : r.expectPages,
        r.text, r.media == null ? '' : r.media, r.blocks == null ? '' : r.blocks,
        r.ok ? '通过' : '有问题', r.problems.join('；')
      ].map(csvCell).join(','));
    });
    return '\uFEFF' + lines.join('\r\n');
  }

  var DIFF_PAGE_LABEL = {
    same: '一样', sameText: '流变字没变', textMoved: '字没变 · 位置挪了', geometry: '版式变了',
    objects: '图/批注变了',
    text: '文字变了', unreadable: '读不出', imageOnly: '图换了',
    added: '新版多出这页', removed: '新版没有这页', moved: '挪了位置'
  };
  var DIFF_META_LABEL = {
    title: '标题', author: '作者', subject: '主题', keywords: '关键词',
    creator: '创建程序', producer: '生成程序', creationDate: '创建时间', modificationDate: '修改时间'
  };

  function diffBrief(s) {
    if (!s) return '（没有这页）';
    return s.w + '×' + s.h + (s.rot ? ' 转 ' + s.rot + '°' : '') + ' · 图 ' + s.images + ' 张 · 批注 ' + s.annots + ' 条';
  }

  function diffPxPct(v) {
    var p = v * 100;
    if (p > 0 && p < 0.01) return '不到 0.01%';
    return p.toFixed(2) + '%';
  }

  /* 变化像素的外接框说成人话：落在页面哪一带 + 横向 / 纵向各占百分之几（y 从纸面顶边往下算） */
  function diffPxWhere(box) {
    if (!box) return '';
    var cx = box.x + box.w / 2, cy = box.y + box.h / 2;
    var v = cy < 0.34 ? '上' : (cy > 0.66 ? '下' : '');
    var h = cx < 0.34 ? '左' : (cx > 0.66 ? '右' : '');
    var at = v ? (h ? v + h : v + '中') : (h ? h + '中' : '中央');
    var pct = function (x) { return (x * 100).toFixed(1) + '%'; };
    return ' · 变化在' + at + '（横向 ' + pct(box.x) + '–' + pct(box.x + box.w) +
      '、纵向 ' + pct(box.y) + '–' + pct(box.y + box.h) + '）';
  }

  function diffPxBit(ch) {
    if (!ch || !ch.px) return '';
    if (ch.px.skip) return ' · 像素：' + ch.px.skip;
    var tail = ch.px.overlap ? '（只比共同可见区）' : '';
    if (!ch.px.ratio) return ' · 像素：纸面一样' + tail;
    return ' · 像素差 ' + diffPxPct(ch.px.ratio) + tail + diffPxWhere(ch.px.box);
  }

  function diffPixelLine(px) {
    if (!px) return '';
    if (!px.done) return px.why || '没做像素比对';
    var bits = [];
    if (px.compare || px.sizeDiff || px.failed || px.skipped) {
      bits.push('比了 ' + px.compare + ' 页，' + px.changed + ' 页纸面有变化');
      if (px.overlap) bits.push('其中 ' + px.overlap + ' 页只比了共同可见区');
      if (px.sizeDiff) bits.push(px.sizeDiff + ' 页没比（旋转不同或没有重叠区）');
      if (px.failed) bits.push(px.failed + ' 页渲染失败没比');
      if (px.skipped) bits.push(px.skipped + ' 页超出 60 页上限没比');
      bits.push('按每页 ' + px.width + ' 像素宽渲染，容差 ' + px.tol + '/255');
      return bits.join(' · ');
    }
    return '没有需要比像素的页（文字 / 版式 / 图数都没看出差别）';
  }

  function diffPageBody(ch) {
    if (ch.status === 'text' || ch.status === 'sameText') {
      var a = (ch.a && ch.a.text) || '（没有文字）';
      var b = (ch.b && ch.b.text) || '（没有文字）';
      return '旧：' + a + ' ｜ 新：' + b;
    }
    if (ch.status === 'textMoved') {
      var mv = ch.moved || {};
      return '文字一个没差，但位置挪了（最大 ' + (mv.max == null ? '?' : mv.max) + ' 磅' +
        (mv.runs ? '、' + mv.runs + ' 处' : '') + '）。';
    }
    if (ch.status === 'geometry' || ch.status === 'objects') {
      return '旧 ' + diffBrief(ch.a) + ' → 新 ' + diffBrief(ch.b);
    }
    if (ch.status === 'unreadable') {
      var why = [];
      if (ch.a && ch.a.why && ch.a.why.length) why.push('旧：' + ch.a.why.join('；'));
      if (ch.b && ch.b.why && ch.b.why.length) why.push('新：' + ch.b.why.join('；'));
      return why.join(' ｜ ');
    }
    if (ch.status === 'imageOnly') {
      return '这页只有图，图换了。' + (ch.px && ch.px.ratio != null ? '' : '想看出差多少，勾上「也逐页比像素」。');
    }
    if (ch.status === 'moved') {
      return '内容和旧版第 ' + ch.aPage + ' 页一样，只是位置挪到了第 ' + ch.bPage + ' 页。';
    }
    if (ch.status === 'added') return '新版有这一页，旧版没有。';
    if (ch.status === 'removed') return '旧版有这一页，新版没有。';
    return '';
  }

  function diffPageDetail(ch) {
    return diffPageBody(ch) + diffPxBit(ch);
  }

  function diffSideText(s) {
    if (!s) return '（没有这页）';
    if (s.text != null) return s.text;
    if (s.why && s.why.length) return '读不出：' + s.why.join('；');
    return diffBrief(s);
  }

  function diffReportCsv(d) {
    var res = d.res, counts = res.counts;
    var head = ['类别', '序号', '状态', '状态码', '旧版页号', '新版页号', '页号偏移', '旧版内容', '新版内容', '说明'];
    var lines = [head.map(csvCell).join(',')];
    var parts = [['same', '一样'], ['sameText', '流变字没变'], ['textMoved', '位置挪了'],
      ['geometry', '版式变了'],
      ['objects', '图/批注变了'], ['text', '文字变了'], ['imageOnly', '图换了'],
      ['unreadable', '读不出'], ['added', '多出页'], ['removed', '少了页'], ['moved', '挪了位置']]
      .filter(function (x) { return x[0] === 'same' || counts[x[0]]; })
      .map(function (x) { return x[1] + ' ' + counts[x[0]] + ' 页'; });
    var al = res.align || {};
    var alignNote = (al.shifted || al.moved)
      ? ('按内容对齐：' + al.shifted + ' 页挪位' + (al.moved ? '、' + al.moved + ' 页换序' : '') +
        '（锚点 ' + al.anchors + ' 个，最大偏移 ' + al.maxShift + ' 页）')
      : '未发生页序偏移';
    if (al.fallback) alignNote += '；' + al.fallback;
    var overall = (res.meta.same ? '文件信息一样' : '文件信息 ' + res.meta.diffs.length + ' 处不同') +
      ' · ' + (res.outline.same ? '书签一样' : '书签 ' + res.outline.diffs.length + ' 处不同') +
      ' · ' + (res.forms.same === null ? '表单读不出'
        : (res.forms.same ? '表单一样' : '表单 ' + res.forms.diffs.length + ' 处不同'));
    lines.push(['总述', '', res.same ? '两版完全一样' : '两版有差别', res.same ? 'same' : 'different',
      res.aPages, res.bPages, '', d.a, d.b,
      parts.join(' · ') + ' · ' + alignNote + ' · ' + overall +
      (res.pixel ? ' · ' + (res.pixel.done ? '像素：' + diffPixelLine(res.pixel) : '像素比对没做：' + (res.pixel.why || '')) : '')
    ].map(csvCell).join(','));
    res.pages.forEach(function (ch) {
      if (ch.status === 'same') return;
      lines.push(['页', ch.page, DIFF_PAGE_LABEL[ch.status] || ch.status, ch.status,
        ch.aPage == null ? '' : ch.aPage, ch.bPage == null ? '' : ch.bPage,
        ch.shift == null ? '' : ch.shift,
        diffSideText(ch.a), diffSideText(ch.b), diffPageDetail(ch)].map(csvCell).join(','));
    });
    res.meta.diffs.forEach(function (m, i) {
      lines.push(['文件信息', i + 1, DIFF_META_LABEL[m.key] || m.key, m.key, '', '', '', m.a, m.b, '']
        .map(csvCell).join(','));
    });
    res.outline.diffs.forEach(function (o) {
      lines.push(['书签', o.at, '', '', '', '', '',
        o.a == null ? '（没有）' : o.a, o.b == null ? '（没有）' : o.b, ''].map(csvCell).join(','));
    });
    res.forms.diffs.forEach(function (f) {
      lines.push(['表单', '', f.side === 'a' ? '只在旧版有' : '只在新版有', f.side, '', '', '',
        f.side === 'a' ? f.field : '', f.side === 'b' ? f.field : '', ''].map(csvCell).join(','));
    });
    if (res.pixel) {
      lines.push(['注意', '', '', '', '', '', '', '', '',
        res.pixel.done
          ? ('像素比对按每页 ' + res.pixel.width + ' 像素宽渲染后比较（容差 ' + res.pixel.tol +
            '/255），只比有字节差别的页、最多 60 页，不是原分辨率逐像素对拍' +
            (res.pixel.overlap ? '；其中 ' + res.pixel.overlap + ' 页两侧尺寸不同，只比了共同可见区' : ''))
          : ('像素比对没做：' + (res.pixel.why || '未知原因'))].map(csvCell).join(','));
    }
    if (res.approx.a || res.approx.b) {
      lines.push(['注意', '', '', '', '', '', '', '', '',
        '旧版 ' + res.approx.a + ' 页 / 新版 ' + res.approx.b +
        ' 页的字体没有对照表，取字按 WinAnsi 猜，可能有误差'].map(csvCell).join(','));
    }
    return '\uFEFF' + lines.join('\r\n');
  }

  PT.uiReport = {
    DIFF_PAGE_LABEL: DIFF_PAGE_LABEL,
    DIFF_META_LABEL: DIFF_META_LABEL,
    diffPxPct: diffPxPct,
    diffPixelLine: diffPixelLine,
    diffPageDetail: diffPageDetail,
    diffReportCsv: diffReportCsv,
    csvCell: csvCell,
    validationCsv: validationCsv
  };
})(typeof window !== 'undefined' ? window : globalThis);
