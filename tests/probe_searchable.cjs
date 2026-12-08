/* 生成搜索 PDF 产物，核对 API 报告和原内容流；像素与取字交给 MuPDF 反查。 */
var assert = require('node:assert/strict');
var fs = require('node:fs');
var path = require('node:path');
var root = path.resolve(__dirname, '..');
var dir = path.join(__dirname, 'searchable');
var out = path.join(dir, 'out');
var jobs = [], failed = [];

globalThis.PT = {};
globalThis.PDFLib = require(path.join(root, 'web/vendor/pdf-lib.min.js'));
['web/js/core.js', 'web/js/engine-pdf.js'].forEach(function (file) {
  eval(fs.readFileSync(path.join(root, file), 'utf8'));
});

function json(file) { return JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')); }

function streams(doc, page) {
  var contents = page.node.Contents(), entries = [];
  if (contents instanceof PDFLib.PDFArray) {
    for (var i = 0; i < contents.size(); i++) entries.push(doc.context.lookup(contents.get(i)));
  } else if (contents) entries.push(contents);
  return entries.map(function (entry) { return Buffer.from(entry.getContents()); });
}

async function job(name, run) {
  try { jobs.push(Object.assign({ job: name }, await run())); }
  catch (e) { failed.push({ job: name, error: String(e.message || e) }); }
}

async function main() {
  var ocr = json('ocr.json'), expected = json('expected.json').fixtures;
  await job('OCR 显示坐标换算', function () {
    var originals = [
      ocr.pages.find(function (p) { return p.fixture === '旋转页.pdf'; }),
      ocr.pages.find(function (p) { return p.fixture === '扫描单栏.pdf' && p.page === 2; })
    ];
    var scale = 200 / 72;
    var raw = originals.map(function (p, i) {
      var height = Math.ceil(p.height * scale);
      var lines = p.lines.map(function (line) {
        var left = line.x * scale, right = (line.x + line.w) * scale;
        var top = height - (line.y + line.h) * scale, bottom = height - line.y * scale;
        var box = [[right, top], [right, bottom], [left, bottom], [left, top]];
        if (i === 0) box = box.map(function (point) { return { x: point[0], y: point[1] }; });
        return { text: line.text, confidence: line.confidence, box: box };
      });
      lines.push({ text: '  ' });
      return { index: p.page - 1, width: Math.ceil(p.width * scale), height: height, scale: scale, lines: lines };
    });
    var converted = PT.pdf.ocrToDisplayPages(raw);
    converted.forEach(function (p, i) {
      var want = originals[i];
      assert.equal(p.page, want.page);
      assert.deepEqual(p.lines.map(function (line) { return line.text; }), want.lines.map(function (line) { return line.text; }));
      p.lines.forEach(function (line) {
        var expected = want.lines.find(function (l) { return l.text === line.text; });
        assert.equal(line.confidence, expected.confidence);
        ['x', 'y', 'w', 'h'].forEach(function (key) {
          assert.ok(Math.abs(line[key] - expected[key]) <= 0.01, line.text + ' ' + key);
        });
      });
    });
    [undefined, 0, -1, Infinity, '2'].forEach(function (badScale) {
      assert.throws(function () {
        PT.pdf.ocrToDisplayPages([Object.assign({}, raw[0], { scale: badScale })]);
      }, /OCR.*scale.*无效/);
    });
    return { pages: converted.length, lines: converted.reduce(function (n, p) { return n + p.lines.length; }, 0) };
  });
  var fontBytes = fs.readFileSync(path.join(dir, 'fonts', 'TestCJK.ttf'));
  var names = Object.keys(expected);
  fs.mkdirSync(out, { recursive: true });
  for (var name of names) {
    await job(name, async function () {
      var input = fs.readFileSync(path.join(dir, name));
      var pages = ocr.pages.filter(function (p) { return p.fixture === name; });
      assert.deepEqual(pages.map(function (p) { return p.lines.map(function (l) { return l.text; }); }),
        expected[name].pages.map(function (p) {
          return p.lines.map(function (l) { return typeof l === 'string' ? l : l.text; });
        }));
      var result = await PT.pdf.addTextLayer(input, { pages: pages, fontBytes: fontBytes, fontName: 'TestCJK' });
      var skipped = name === '已有文字层.pdf' ? [1] : [];
      var drawn = pages.filter(function (p) { return !skipped.includes(p.page); }).map(function (p) {
        return { page: p.page, lines: p.lines.length, chars: p.lines.reduce(function (n, l) { return n + Array.from(l.text).length; }, 0) };
      });
      assert.ok(result.bytes instanceof Uint8Array);
      assert.equal(result.inputBytes, input.length);
      assert.equal(result.outputBytes, result.bytes.length);
      assert.equal(result.pages, drawn.length);
      assert.equal(result.lines, drawn.reduce(function (n, p) { return n + p.lines; }, 0));
      assert.equal(result.chars, drawn.reduce(function (n, p) { return n + p.chars; }, 0));
      assert.deepEqual(result.pagesDrawn, drawn);
      assert.deepEqual(result.skipped.map(function (p) { return p.page; }), skipped);
      assert.ok(result.skipped.every(function (p) { return /已有.*文字/.test(p.why); }));
      assert.deepEqual(result.missingChars, []);
      assert.ok(result.font.name === 'TestCJK' && result.font.subset && result.font.bytes < fontBytes.length);
      var original = await PT.pdf.load(input), output = await PT.pdf.load(result.bytes);
      assert.equal(output.getPageCount(), original.getPageCount());
      for (var i = 0; i < original.getPageCount(); i++) {
        var before = streams(original, original.getPage(i)), after = streams(output, output.getPage(i));
        assert.equal(after.length, before.length + (skipped.includes(i + 1) ? 0 : 1));
        assert.deepEqual(after.slice(0, before.length), before);
      }
      var written = path.join(out, name);
      fs.writeFileSync(written, result.bytes);
      return { pages: result.pages, lines: result.lines, chars: result.chars, skipped: skipped, font: result.font };
    });
  }

  var input = fs.readFileSync(path.join(dir, '扫描单栏.pdf'));
  var sample = ocr.pages.find(function (p) { return p.fixture === '扫描单栏.pdf' && p.page === 1; });
  await job('缺少字体', async function () {
    await assert.rejects(PT.pdf.addTextLayer(input, { pages: [sample] }), /缺少 fontBytes.*字体/);
  });
  await job('字体无效', async function () {
    await assert.rejects(PT.pdf.addTextLayer(input, { pages: [sample], fontBytes: new Uint8Array(40) }), /不是有效的 TrueType 字体/);
  });
  await job('空文字行', async function () {
    var result = await PT.pdf.addTextLayer(input, { pages: [{ page: 1, lines: [] }], fontBytes: fontBytes });
    assert.equal(result.pages, 0);
    assert.deepEqual(result.skipped, [{ page: 1, why: '没有 OCR 文字行' }]);
    assert.deepEqual(Buffer.from(result.bytes), input);
  });
  await job('干跑和缺字', async function () {
    var records = fs.readdirSync(out);
    var line = Object.assign({}, sample.lines[0], { text: '中🙂𠀀🙂' });
    var noise = Object.assign({}, line, { text: '🧪', h: 0.5 });
    var result = await PT.pdf.addTextLayer(input, { pages: [{ page: 1, lines: [line, noise] }], fontBytes: fontBytes, dryRun: true });
    assert.equal(result.bytes, null);
    assert.equal(result.outputBytes, 0);
    assert.deepEqual(result.pagesDrawn, [{ page: 1, lines: 1, chars: 2 }]);
    assert.deepEqual(result.missingChars, ['🙂']);
    assert.ok(result.font.subset && result.font.glyphs === 3);
    assert.deepEqual(fs.readdirSync(out), records);
  });
  await job('已加 OCR 的页再次跳过', async function () {
    var output = fs.readFileSync(path.join(out, '扫描单栏.pdf'));
    var result = await PT.pdf.addTextLayer(output, { pages: [sample], fontBytes: fontBytes });
    assert.equal(result.pages, 0);
    assert.deepEqual(result.skipped, [{ page: 1, why: '该页已有可提取文字' }]);
    assert.deepEqual(Buffer.from(result.bytes), output);
    var forced = await PT.pdf.addTextLayer(output, { pages: [sample], fontBytes: fontBytes, skipPagesWithText: false, dryRun: true });
    assert.equal(forced.pages, 1);
  });
  await job('离线 pdf.js 缺少预置 CMap 时跳过原文字页', async function () {
    var reader = require(path.join(root, 'web/vendor/pdf.min.js'));
    reader.GlobalWorkerOptions.workerSrc = path.join(root, 'web/vendor/pdf.worker.min.js');
    PT.initPdfjs(reader);
    var name = '已有文字层.pdf';
    var pages = ocr.pages.filter(function (p) { return p.fixture === name; });
    var result = await PT.pdf.addTextLayer(fs.readFileSync(path.join(dir, name)), { pages: pages, fontBytes: fontBytes, dryRun: true });
    assert.equal(result.pages, 1);
    assert.deepEqual(result.skipped, [{ page: 1, why: '该页已有可提取文字' }]);
  });
}

main().catch(function (e) {
  failed.push({ job: '载入夹具', error: String(e.message || e) });
}).finally(function () {
  console.log('SEARCHABLE ' + JSON.stringify({ ok: !failed.length, jobs: jobs, failed: failed }));
  if (failed.length) process.exitCode = 1;
});
