/* 隐藏内容抹字探针：把 tests/hidden/ 的夹具交给 PT.pdf.redact，产物落 tests/hidden/out/，
   再由 tests/check_hidden.py 用 MuPDF 反查「还剩哪里读得出」。
   跑法：ELECTRON_RUN_AS_NODE=1 ./desktop/runtime/electron.exe tests/probe_hidden.cjs */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
globalThis.PT = {};
globalThis.PDFLib = require(path.join(ROOT, 'web/vendor/pdf-lib.min.js'));
for (const f of ['web/js/core.js', 'web/js/engine-pdf.js']) eval(fs.readFileSync(path.join(ROOT, f), 'utf8'));
const PT = globalThis.PT;
const MARK = process.env.PT_MARK || '占位某某';
const OUT = path.join(ROOT, 'tests', 'hidden', 'out');

async function run(name, src, opts) {
  const bytes = new Uint8Array(fs.readFileSync(path.join(ROOT, src)));
  const t0 = Date.now();
  const r = await PT.pdf.redact(bytes, opts);
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, name), Buffer.from(r.bytes));
  return { job: name, src: src, ms: Date.now() - t0, hitsTotal: r.hitsTotal,
    bodyRemoved: r.removed.map(x => x.page), streams: r.streams,
    hidden: r.hidden, hiddenCleared: r.hiddenCleared, verify: r.verify,
    imageOnly: r.imageOnly,
    unreadable: r.unreadable, skipped: r.skipped };
}

async function main() {
  const rows = [];
  rows.push(await run('全份抹.pdf', 'tests/hidden/带批注与表单.pdf', { keywords: [MARK] }));
  rows.push(await run('只第1页.pdf', 'tests/hidden/带批注与表单.pdf', { keywords: [MARK], pages: [1] }));
  rows.push(await run('关掉隐藏层.pdf', 'tests/hidden/带批注与表单.pdf', { keywords: [MARK], hidden: false }));
  rows.push(await run('只便签.pdf', 'tests/hidden/只便签.pdf', { keywords: [MARK] }));
  rows.push(await run('不存在的词.pdf', 'tests/hidden/带批注与表单.pdf', { keywords: ['查无此词'] }));
  rows.push(await run('扫描页.pdf', 'tests/hidden/扫描页.pdf', { keywords: [MARK] }));
  fs.writeFileSync(path.join(ROOT, 'tests', 'hidden-report.json'), JSON.stringify({ mark: MARK, rows: rows }, null, 2), 'utf8');
  console.log('HIDDEN ' + JSON.stringify({
    ok: rows.every(r => r.verify.left === 0),
    jobs: rows.map(r => ({ j: r.job, hit: r.hitsTotal, clr: r.hidden.cleared,
      ap: r.hidden.apStreams + '/' + r.hidden.apScanned, kinds: Array.from(new Set(r.hiddenCleared.map(x => x.kind))),
      sk: r.hidden.skipped, noPage: r.hidden.noPage, pic: (r.imageOnly || []).map(x => x.page).join(','),
      v: r.verify.left, un: r.unreadable.length, ms: r.ms }))
  }));
}
main().catch(e => { console.log('HIDDEN ' + JSON.stringify({ ok: false, error: String(e && e.stack || e) })); process.exitCode = 1; });
