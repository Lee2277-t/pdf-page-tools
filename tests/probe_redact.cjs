/* 页面抹字探针：对夹具跑 PT.pdf.redact，产物落 tests/redact/out/ 交给 tests/check_redact.py 用 MuPDF 反查。
   跑法：ELECTRON_RUN_AS_NODE=1 ./desktop/runtime/electron.exe tests/probe_redact.cjs */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

globalThis.PT = {};
globalThis.PDFLib = require(path.join(ROOT, 'web/vendor/pdf-lib.min.js'));
for (const f of ['web/js/core.js', 'web/js/engine-pdf.js']) {
  eval(fs.readFileSync(path.join(ROOT, f), 'utf8'));
}
const PT = globalThis.PT;

const OUT = path.join(ROOT, 'tests', 'redact', 'out');
function u8(p) { return new Uint8Array(fs.readFileSync(p)); }

const JOBS = [
  { src: 'fixtures/审计证据汇编.pdf', key: '汇编', words: ['张三', '李四', '08812345'] },
  { src: 'tests/meta/带隐私信息.pdf', key: '隐私件', words: ['占位正文'] },
  { src: 'tests/meta/改过两版.pdf', key: '两版', words: ['占位正文'] },
  { src: 'tests/meta/干净件.pdf', key: '干净', words: ['不存在的词'] },
  { src: 'fixtures/审计证据汇编.pdf', key: '汇编只第3页', words: ['张三'], pages: [3] },
  /* 按规律抹（轮 45）：数字串 / 不分大小写 / 同义词 alternation / 与关键词合用 */
  { src: 'fixtures/审计证据汇编.pdf', key: '汇编正则数字', patterns: ['08\\d{6}'] },
  { src: 'fixtures/审计证据汇编.pdf', key: '汇编正则大小写', patterns: ['a-2026-001'], pages: [1] },
  { src: 'fixtures/审计证据汇编.pdf', key: '汇编正则同义词', patterns: ['张.|李.'], pages: [2] },
  { src: 'fixtures/审计证据汇编.pdf', key: '汇编混合', words: ['张三'], patterns: ['08\\d{6}'], pages: [10] }
];

async function main() {
  if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });
  const rows = [];
  for (const j of JOBS) {
    const bytes = u8(path.join(ROOT, j.src));
    const t0 = Date.now();
    const r = await PT.pdf.redact(bytes, { keywords: j.words || [], patterns: j.patterns || [], pages: j.pages });
    const name = j.key + '.pdf';
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.bytes));
    /* 反查工具只认「产物里该消失的字面」：正则作业把引擎记下的命中原文交给它，不叫它去猜正则语义 */
    const checkWords = (j.patterns && j.patterns.length)
      ? [...new Set((r.labels || []).filter(l => l.indexOf('re:') === 0)
          .flatMap(l => (r.perWord[l] || []).map(x => String(x.text).replace(/\s+/g, '')))
          .filter(Boolean))]
      : [];
    rows.push({
      job: j.key, src: j.src, out: name, words: j.words || [], patterns: j.patterns || [],
      checkWords: checkWords.length ? (j.words || []).concat(checkWords) : undefined,
      pages: j.pages || 'all',
      ms: Date.now() - t0,
      pageCount: r.pages, scanned: r.scanned, streams: r.streams,
      hits: r.hits, hitsTotal: r.hitsTotal, removedTotal: r.removedTotal,
      labels: r.labels,
      removedPages: r.removed.map(x => x.page),
      removedSample: r.removed.slice(0, 3),
      skipped: r.skipped.length, skipWhy: r.skipped.slice(0, 3).map(x => x.why),
      unreadable: r.unreadable.length, unreadSample: r.unreadable.slice(0, 3),
      shared: r.shared.length,
      verify: r.verify,
      inputBytes: r.inputBytes, outputBytes: r.outputBytes
    });
  }
  /* 加密件必须被拦住，而不是「抹了个寂寞」 */
  let threw = null;
  try {
    await PT.pdf.redact(u8(path.join(ROOT, 'fixtures/加密示例.pdf')), { keywords: ['张三'] });
  } catch (e) { threw = String(e && e.message || e); }
  /* 空关键词也要立刻拒绝，别把整份文件白跑一遍 */
  let emptyThrew = null;
  try {
    await PT.pdf.redact(u8(path.join(ROOT, 'tests/meta/干净件.pdf')), { keywords: ['  '] });
  } catch (e) { emptyThrew = String(e && e.message || e); }
  /* 正则的两条闸门：写错的当场拒绝；量词套量词的也拒绝，不把卡死留给用户 */
  let badRe = null, nestedRe = null;
  const clean = u8(path.join(ROOT, 'tests/meta/干净件.pdf'));
  try { await PT.pdf.redact(clean, { patterns: ['('] }); } catch (e) { badRe = String(e && e.message || e); }
  try { await PT.pdf.redact(clean, { patterns: ['(a+)+'] }); } catch (e) { nestedRe = String(e && e.message || e); }
  /* 反过来：定长组再重复是安全的，不该被误拦 */
  let safeReOk = false;
  try { await PT.pdf.redact(clean, { patterns: ['(\\d{2}){3,}'], dryRun: true }); safeReOk = true; } catch (e) { }
  /* 只有正则、没有关键词也算「说了要抹什么」，不能被空条件拦下；而且真能找到那串数字 */
  const onlyPat = await PT.pdf.redact(u8(path.join(ROOT, 'fixtures/审计证据汇编.pdf')), { patterns: ['08\\d{6}'], dryRun: true });

  const report = { rows: rows, encryptedRefused: threw, emptyRefused: emptyThrew,
    badRegexRefused: badRe, nestedRefused: nestedRe, safeRegexAccepted: safeReOk, patternOnlyHits: onlyPat.hitsTotal };
  fs.writeFileSync(path.join(ROOT, 'tests', 'redact-report.json'), JSON.stringify(report, null, 2), 'utf-8');
  console.log('REDACT ' + JSON.stringify({
    ok: rows.every(r => r.verify.checked ? r.verify.left === 0 : true) && !!badRe && !!nestedRe && safeReOk && onlyPat.hitsTotal === 1,
    jobs: rows.map(r => ({ j: r.job, hit: r.hitsTotal, rm: r.removedTotal, pg: r.removedPages.length, un: r.unreadable, sk: r.skipped, v: r.verify, ms: r.ms })),
    encryptedRefused: threw, emptyRefused: emptyThrew,
    badRegexRefused: badRe, nestedRefused: nestedRe, safeRegexAccepted: safeReOk
  }));
}

main().catch(e => { console.log('REDACT ' + JSON.stringify({ ok: false, error: String(e && e.stack || e) })); process.exitCode = 1; });
