/* 字体瘦身探针：对夹具跑 PT.pdf.subsetFonts，产物落 tests/subset/out/ 交给 tests/check_subset.py 用 MuPDF 反查。
   跑法：ELECTRON_RUN_AS_NODE=1 ./desktop/runtime/electron.exe tests/probe_subset.cjs */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

globalThis.PT = {};
globalThis.PDFLib = require(path.join(ROOT, 'web/vendor/pdf-lib.min.js'));
for (const f of ['web/js/core.js', 'web/js/engine-pdf.js']) {
  eval(fs.readFileSync(path.join(ROOT, f), 'utf8'));
}
const PT = globalThis.PT;

const OUT = path.join(ROOT, 'tests', 'subset', 'out');
function u8(p) { return new Uint8Array(fs.readFileSync(p)); }

const SRC = [
  'fixtures/审计证据汇编.pdf',
  'tests/meta/干净件.pdf',
  'tests/meta/带签名域.pdf'
];

async function main() {
  if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });
  const rows = [];

  for (const src of SRC) {
    const bytes = u8(path.join(ROOT, src));
    const t0 = Date.now();
    const r = await PT.pdf.subsetFonts(bytes, {});
    const key = path.basename(src, '.pdf');
    fs.writeFileSync(path.join(OUT, key + '.pdf'), Buffer.from(r.bytes));
    rows.push({
      job: key, src: src, out: key + '.pdf', ms: Date.now() - t0,
      unchanged: !!r.unchanged, inputBytes: r.stats.inputBytes, outputBytes: r.stats.outputBytes,
      saved: r.stats.saved, fonts: r.stats.fonts, tried: r.stats.tried, subset: r.stats.subset,
      glyphs: r.stats.glyphs, glyphsKept: r.stats.glyphsKept, streams: r.stats.streams,
      dropped: r.stats.dropped, skipped: r.stats.skipped
    });
  }

  /* 真正的终点场景：拆 4 页 → 每份上限 0.2 MB（轮 7 在这份上明确压不动，见差距清单 §3.16 残留） */
  const big = u8(path.join(ROOT, 'fixtures/审计证据汇编.pdf'));
  const sp = await PT.pdf.split(big, [{ pages: [1, 2, 3, 4] }], {});
  const files = sp.map((o, i) => ({ name: '拆4页' + (i + 1) + '.pdf', data: o.data }));
  const before = files.map(f => f.data.length);
  const capRes = await PT.pdf.capOutputs(files, 0.2, {});
  for (let i = 0; i < files.length; i++) {
    fs.writeFileSync(path.join(OUT, files[i].name), Buffer.from(files[i].data));
  }
  rows.push({
    job: 'cap0.2', src: 'fixtures/审计证据汇编.pdf 拆 4 页', out: files.map(f => f.name).join(','),
    before: before, targetBytes: capRes.targetBytes, pdfs: capRes.pdfs, capped: capRes.capped,
    fonted: capRes.fonted, over: capRes.over.map(o => ({ name: o.name, bytes: o.bytes })),
    afterBytes: capRes.afterBytes
  });

  /* 判据：嵌了整份字体的件要真瘦下来（省九成以上）；没嵌字体 / 有表单的要如实拒绝；
     拆 4 页 + 每份 0.2 MB 上限这条是轮 7 明确压不动的死路，现在必须达标且写明是字体瘦的 */
  const byName = {};
  rows.forEach(r => { byName[r.job] = r; });
  const full = byName['审计证据汇编'], cap = byName['cap0.2'];
  const problems = [];
  if (!full || full.unchanged || full.subset !== 1) problems.push('整份件没瘦下来');
  if (full && full.outputBytes * 10 > full.inputBytes) problems.push('整份件省不到九成');
  if (full && full.glyphsKept > 600) problems.push('留下的字形太多（' + full.glyphsKept + '）');
  if (!byName['干净件'] || !byName['干净件'].unchanged) problems.push('没嵌字体的件该如实不动');
  if (!byName['带签名域'] || !byName['带签名域'].unchanged) problems.push('有表单的件该如实拒绝');
  if (!cap || cap.capped !== 1 || cap.fonted !== 1 || cap.over.length) problems.push('每份 0.2 MB 上限没达标');
  console.log('SUBSET ' + JSON.stringify({
    ok: !problems.length, problems: problems,
    expect: { full: full && [full.inputBytes, full.outputBytes, full.glyphs, full.glyphsKept],
              cap: cap && [cap.before, cap.afterBytes, cap.targetBytes] },
    rows: rows
  }));
}

main().catch(e => { console.error('SUBSET_FAIL ' + (e && e.message)); process.exit(1); });
