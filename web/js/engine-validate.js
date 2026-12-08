/* 拆分后自动校验：每份产物回读一遍，检查页数、文字、媒体是否正常 */
(function (global) {
  'use strict';
  var PT = (global.PT = global.PT || {});

  PT.validate = {
    /* 单份回读，返回 {kind, count, pageCount, blockCount, media, firstText, size} */
    async probe(kind, bytes, textPage) {
      if (kind === 'pdf') {
        var d = await PT.pdf.load(bytes);
        var count = d.getPageCount();
        var firstText = 0;
        try {
          var js = await PT.pdfjs.open(bytes.slice(0));
          firstText = ((await PT.pdfjs.pageText(js, textPage || 1)) || '').trim().length;
        } catch (e) { /* 文字提取失败不阻断校验 */ }
        return { kind: kind, count: count, firstText: firstText, size: bytes.length };
      }
      if (kind === 'docx') {
        var i = await PT.docx.inspect(bytes);
        return { kind: kind, pageCount: i.pageCount, blockCount: i.blockCount, media: (i.media || []).length, size: bytes.length };
      }
      if (kind === 'pptx') {
        var s = await PT.pptx.inspect(bytes);
        return { kind: kind, count: s.count, media: (s.media || []).length, size: bytes.length };
      }
      throw new Error('未知格式：' + kind);
    },

    /* 规则检查：expect.pages 是总页数，expect.textPage 是抽查文字的页码（默认首页）。 */
    async check(kind, bytes, expect) {
      expect = expect || {};
      try {
        var info = await this.probe(kind, bytes, expect.textPage);
        var problems = [];
        if (kind === 'docx') {
          // Word 页数是估算值，只作参考，不判失败
          if (expect.pages != null && info.pageCount !== expect.pages) {
            problems.push('Word 重新排版后约 ' + info.pageCount + ' 页（预期 ' + expect.pages + ' 页，估算有 ±1 页误差属正常）');
          }
          if (!info.blockCount) problems.push('没读到任何段落');
        } else {
          if (expect.pages != null && info.count !== expect.pages) {
            problems.push('页数不符：应有 ' + expect.pages + ' 页，实际 ' + info.count + ' 页');
          }
          if (kind === 'pdf' && !info.firstText) {
            var where = expect.textPage > 1 ? '第 ' + expect.textPage + ' 页' : '第一页';
            problems.push(where + '提取不到文字（可能是扫描件，或字体没有文字层）');
          }
          if (kind === 'pptx' && !info.count) problems.push('没有幻灯片');
        }
        return { ok: problems.length === 0, problems: problems, info: info };
      } catch (e) {
        return { ok: false, problems: ['校验失败：' + ((e && e.message) || String(e))], info: null };
      }
    },

    /* 批量校验：outputs = [{name, data, kind, pages}] → { total, failed, rows:[...] } */
    async runAll(outputs, onProgress) {
      var rows = [], failed = 0;
      for (var i = 0; i < outputs.length; i++) {
        PT.checkCancel();
        var o = outputs[i];
        var expectPages = o.pages && o.pages.length;
        var r = await this.check(o.kind, o.data, { pages: expectPages, textPage: o.textPage });
        if (!r.ok) failed++;
        var note = '', pages = null, text = '—', media = null, blocks = null;
        if (r.info) {
          if (o.kind === 'pdf') {
            pages = r.info.count;
            text = r.info.firstText ? '有' : '无';
            note = pages + ' 页' + (r.info.firstText ? ' · 有文字' : ' · 无文字层');
          } else if (o.kind === 'pptx') {
            pages = r.info.count;
            media = r.info.media;
            note = pages + ' 页 · 媒体 ' + media + ' 个';
          } else {
            pages = r.info.pageCount;
            media = r.info.media;
            blocks = r.info.blockCount;
            note = '约 ' + pages + ' 页 · ' + blocks + ' 段';
          }
        }
        rows.push({
          name: o.name, ok: r.ok, problems: r.problems, note: note,
          kind: o.kind, size: (o.data && o.data.length) || 0,
          pages: pages, expectPages: expectPages, text: text, media: media, blocks: blocks
        });
        if (onProgress) onProgress(i + 1, outputs.length);
      }
      return { total: rows.length, failed: failed, rows: rows };
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
