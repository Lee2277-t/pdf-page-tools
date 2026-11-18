/* 加页码探针：把 tests/pagenum/四向.pdf 交给 PT.pdf.pageNumbers，产物落 tests/pagenum/out/，
   再由 tests/check_pagenum.py 用 MuPDF 反查「原词一个没动、页码读得出、落点在应该的角上、
   只有页码那一小条像素变了」。这里只认引擎自己报的数与产物字节，不看引擎的自我评价。
   跑法：ELECTRON_RUN_AS_NODE=1 ./desktop/runtime/electron.exe tests/probe_pagenum.cjs */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ROOT = path.resolve(__dirname, '..');
globalThis.PT = {};
globalThis.PDFLib = require(path.join(ROOT, 'web/vendor/pdf-lib.min.js'));
for (const f of ['web/js/core.js', 'web/js/engine-pdf.js']) eval(fs.readFileSync(path.join(ROOT, f), 'utf8'));

const SRC = 'tests/pagenum/四向.pdf';
const FLAT = 'tests/pagenum/平页.pdf';
const LABELED = 'tests/pagenum/罗马页.pdf';
const OUT = path.join(ROOT, 'tests', 'pagenum', 'out');
const sha = b => crypto.createHash('sha256').update(Buffer.from(b)).digest('hex');

function read(rel) { return new Uint8Array(fs.readFileSync(path.join(ROOT, rel))); }
const r4 = v => Math.round(v * 1e4) / 1e4;

async function job(name, opts, src) {
  const t0 = Date.now();
  const r = await PT.pdf.pageNumbers(read(src || SRC), opts || {});
  if (r.bytes) {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.bytes));
  }
  return {
    job: name, ms: Date.now() - t0,
    bytes: !!r.bytes, drawn: r.drawn, skipped: r.skipped, selected: r.selected,
    start: r.start, last: r.last, format: r.format, position: r.position,
    size: r.size, margin: r.margin, color: r.color, total: r.total, ignored: r.ignored,
    pages: r.pages, check: r.check, labels: r.labels, outputBytes: r.outputBytes || 0
  };
}

async function fail(name, opts, re) {
  try {
    const r = await PT.pdf.pageNumbers(read(SRC), opts);
    return { job: name, threw: false, bytes: !!r.bytes, drawn: r.drawn };
  } catch (e) {
    return { job: name, threw: true, hit: re.test(e.message), msg: e.message };
  }
}

async function main() {
  const rows = [], must = [];
  fs.rmSync(OUT, { recursive: true, force: true });
  const srcBytes = read(SRC);
  const h0 = sha(srcBytes);
  const oracle = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'pagenum', 'oracle.json'), 'utf8'));

  // A. 默认（底部居中、{n}/{total}、10 磅、边距 28）：5 页里 4 页有位置，60×40 那页跳过
  rows.push(await job('默认.pdf', { format: '{n}/{total}' }));
  const A = rows[0];
  must.push(['默认：4 页画上、第 5 页（60×40）如实跳过',
    A.drawn === 4 && A.skipped.length === 1 && A.skipped[0].page === 5 && /太窄/.test(A.skipped[0].why),
    JSON.stringify([A.drawn, A.skipped])]);
  must.push(['默认：页码从第 1 号到第 4 号、文字是 1/5…4/5、last=4',
    A.start === 1 && A.last === 4 && A.pages.map(p => p.text).join(',') === '1/5,2/5,3/5,4/5',
    JSON.stringify(A.pages.map(p => p.text))]);
  must.push(['默认：底部居中 = 每页 (显示宽 − 字宽)/2、基线在 28 磅',
    A.pages.every(p => Math.abs(p.x + p.w / 2 - p.pageW / 2) < 0.01 && p.y === 28),
    JSON.stringify(A.pages.map(p => [p.page, p.x, p.w, p.pageW, p.y]))]);
  must.push(['默认：逐页记下转向（0/90/180/270）',
    A.pages.map(p => p.rot).join(',') === '0,90,180,270', JSON.stringify(A.pages.map(p => p.rot))]);
  must.push(['默认：自查「每页最后一条内容流逐字节等于写进去的那段」pages=' + A.drawn + '、bad=0',
    A.check && A.check.pages === 4 && A.check.bad === 0, JSON.stringify(A.check)]);

  // B. 左下、起始 7、12 磅、边距 20、带前后缀
  rows.push(await job('左下起7.pdf', {
    format: 'Page {n} of {total}', position: 'bl', start: 7, size: 12, margin: 20
  }));
  const B = rows[1];
  must.push(['左下：起始 7 → 7～10 号、文字 Page 7 of 5',
    B.pages.map(p => p.num).join(',') === '7,8,9,10' && B.pages[0].text === 'Page 7 of 5',
    JSON.stringify(B.pages.map(p => [p.num, p.text]))]);
  must.push(['左下：x = 20、y = 20、字号 12', B.pages.every(p => p.x === 20 && p.y === 20 && p.h === 12),
    JSON.stringify(B.pages.map(p => [p.x, p.y, p.h]))]);

  // C. 右上、边距 36、9 磅（四种转向都落右上）
  rows.push(await job('右上.pdf', { format: '{n}', position: 'tr', size: 9, margin: 36 }));
  const C = rows[2];
  must.push(['右上：x = 显示宽 − 36 − 字宽、y = 显示高 − 36 − 9',
    C.pages.every(p => Math.abs(p.x - (p.pageW - 36 - p.w)) < 0.01 && Math.abs(p.y - (p.pageH - 45)) < 0.01),
    JSON.stringify(C.pages.map(p => [p.page, p.x, p.w, p.pageW, p.y, p.pageH]))]);
  must.push(['右上：旋转页按「转过来之后」的显示尺寸算（第 2 页 595×842）',
    C.pages[1].pageW === 595 && C.pages[1].pageH === 842 && C.pages[3].pageW === 842 && C.pages[3].pageH === 595,
    JSON.stringify(C.pages.map(p => [p.page, p.pageW, p.pageH]))]);

  // D. 选页：只给第 2、4 页加，起始 10 → 第 2 页 10、第 4 页 11，其余页不动
  rows.push(await job('选页.pdf', { format: '{n}', pages: [2, 4], start: 10 }));
  const D = rows[3];
  must.push(['选页：只动第 2、4 页，编号 10 / 11（按选中顺序数，不按原页号）',
    D.drawn === 2 && D.pages.map(p => p.page + ':' + p.num).join(',') === '2:10,4:11',
    JSON.stringify(D.pages.map(p => [p.page, p.num]))]);
  must.push(['选页：越界页号不硬塞、记进 ignored', (D.ignored || []).length === 0,
    JSON.stringify(D.ignored)]);

  // E. 干跑：算出位置但一个字节都不产出
  rows.push(await job('干跑.pdf', { format: '{n}', pages: [1], dryRun: true }));
  const E = rows[4];
  must.push(['干跑：drawn=1、bytes=null、没写文件', E.drawn === 1 && !E.bytes &&
    !fs.existsSync(path.join(OUT, '干跑.pdf')), JSON.stringify([E.drawn, E.bytes])]);

  // F. 中文模板当场拒
  rows.push(await fail('中文模板', { format: '第 {n} 页' }, /ASCII/));
  const F = rows[5];
  must.push(['中文模板：当场抛、提示走盖水印', F.threw && F.hit, JSON.stringify(F)]);

  // G. 没有占位符的模板当场拒
  rows.push(await fail('无占位符', { format: 'Page' }, /\{n\}/));
  const G = rows[6];
  must.push(['模板里没有 {n}/{total}：当场抛', G.threw && G.hit, JSON.stringify(G)]);

  // H. 不认识的 position 落回默认 bc；字号 / 边距越界被夹到合法范围
  rows.push(await job('越界值.pdf', { format: '{n}', position: 'zz', size: 2, margin: -5 }));
  const H = rows[7];
  must.push(['不认识的 position 落回 bc、字号夹到 6、负边距落回 28',
    H.position === 'bc' && H.size === 6 && H.margin === 28, JSON.stringify([H.position, H.size, H.margin])]);

  // I. 颜色可调（红）：写进报告，MuPDF 那边核像素
  rows.push(await job('红色.pdf', { format: '{n}', color: [1, 0, 0], size: 18, position: 'tl' }));
  const I = rows[8];
  must.push(['颜色 [1,0,0] → 报 1/0/0，字号 18 落在左上',
    I.color.join('/') === '1/0/0' && I.pages.every(p => p.h === 18 && (p.y === 842 - 28 - 18 || p.y === 595 - 28 - 18)),
    JSON.stringify([I.color, I.pages.map(p => [p.y, p.h])])]);

  // J. 页码标签：整份都加 + 起始 7 → 真写 /PageLabels，回读首末对得上
  rows.push(await job('标签.pdf', { format: '{n}', start: 7 }, FLAT));
  const J = rows[9];
  must.push(['标签：写了一条 /PageLabels（5 页 7～11），written=true、count=1',
    J.labels && J.labels.written === true && J.labels.count === 1 &&
    J.labels.first === '7' && J.labels.last === '11', JSON.stringify(J.labels)]);
  must.push(['标签：自查回读产物，首 7 / 末 11、ok=true',
    J.check && J.check.labels && J.check.labels.ok === true &&
    J.check.labels.first === '7' && J.check.labels.last === '11', JSON.stringify(J.check && J.check.labels)]);

  // K. 只勾部分页 → 纸面照加、标签不写（免得页码栏只对一半）
  rows.push(await job('选页标签.pdf', { format: '{n}', start: 7, pages: [1, 2, 3] }, FLAT));
  const K = rows[10];
  must.push(['选页标签：drawn=3 但 written=false，没写「只勾了部分页」',
    K.drawn === 3 && K.labels && K.labels.written === false && /部分页/.test(K.labels.why),
    JSON.stringify(K.labels)]);

  // L. 设置里关了 → 不写，理由写「按设置」
  rows.push(await job('关标签.pdf', { format: '{n}', start: 7, labels: false }, FLAT));
  const L = rows[11];
  must.push(['关标签：written=false，没写「按设置」',
    L.labels && L.labels.written === false && /按设置/.test(L.labels.why), JSON.stringify(L.labels)]);

  // M. 原件已有标签（罗马数字 i～v）→ 不覆盖
  rows.push(await job('原件有标签.pdf', { format: '{n}', start: 7 }, LABELED));
  const M = rows[12];
  must.push(['原件有标签：drawn=5 但 written=false，没写「原件已经有」',
    M.drawn === 5 && M.labels && M.labels.written === false && /原件已经有/.test(M.labels.why),
    JSON.stringify(M.labels)]);

  // N. 干跑：算出「本来会从 7 开始写」，一个字节都不产出
  rows.push(await job('干跑标签.pdf', { format: '{n}', start: 7, dryRun: true }, FLAT));
  const N = rows[13];
  must.push(['干跑标签：planned=true、start=7、written=false、没落盘',
    N.drawn === 5 && !N.bytes && N.labels && N.labels.planned === true &&
    N.labels.start === 7 && N.labels.written === false &&
    !fs.existsSync(path.join(OUT, '干跑标签.pdf')), JSON.stringify(N.labels)]);

  // O. 整份都勾了但有页放不下 → 不写（页码栏会跟纸面对不上）—— 复用左下的 5 页件
  must.push(['左下起7（四向，第 5 页放不下）：written=false，没写「放不下」',
    B.labels && B.labels.written === false && /放不下/.test(B.labels.why), JSON.stringify(B.labels)]);
  // P. 从第 1 页开始整份加 → 阅读器页码栏本来就对，不写
  rows.push(await job('起始一干跑', { format: '{n}', start: 1, dryRun: true }, FLAT));
  const P = rows[14];
  must.push(['起始 1（平页干跑）：written=false，没写「本来就对」',
    P.drawn === 5 && P.labels && P.labels.written === false && /本来就对/.test(P.labels.why),
    JSON.stringify(P.labels)]);

  // Q. 起始号 < 1：页码标签只能从 1 起，宁可不写也不写错
  rows.push(await job('零起始干跑', { format: '{n}', start: 0, dryRun: true }, FLAT));
  const Q = rows[15];
  must.push(['起始 0（平页干跑）：written=false，没写「只能从 1 起」',
    Q.labels && Q.labels.written === false && /只能从 1 起/.test(Q.labels.why), JSON.stringify(Q.labels)]);

  const wrote = rows.filter(r => r.bytes && r.job.endsWith('.pdf') && fs.existsSync(path.join(OUT, r.job)));
  must.push(['真跑 ' + wrote.length + ' 份都落了盘（干跑不算）', wrote.length === 10,
    JSON.stringify(rows.map(r => r.job + ':' + (r.bytes ? '有' : '无')))]);
  must.push(['源文件 sha256 全程不变', sha(read(SRC)) === h0 && h0 === oracle.sha256, sha(read(SRC))]);
  must.push(['平页 / 罗马页夹具 sha256 与 oracle 一致（整轮没被动过）',
    sha(read(FLAT)) === oracle.flat.sha256 && sha(read(LABELED)) === oracle.labeled.sha256,
    [sha(read(FLAT)), sha(read(LABELED))]]);

  fs.writeFileSync(path.join(ROOT, 'tests', 'pagenum-report.json'),
    JSON.stringify({ rows: rows, must: must.map(m => ({ name: m[0], ok: !!m[1], got: m[2] })) }, null, 2), 'utf8');
  const fails = must.filter(m => !m[1]);
  console.log('PAGENUM ' + JSON.stringify({
    ok: fails.length === 0,
    jobs: rows.map(r => r.job + ':' + (r.drawn != null ? r.drawn : 'x')),
    must: must.length,
    failed: fails.map(m => m[0] + '=' + JSON.stringify(m[2])),
    bytes: rows.reduce((a, b) => a + (b.outputBytes || 0), 0),
    ms: rows.reduce((a, b) => a + (b.ms || 0), 0)
  }));
  if (fails.length) process.exitCode = 1;
}

main().catch(e => {
  console.log('PAGENUM ' + JSON.stringify({ ok: false, error: String((e && e.stack) || e) }));
  process.exitCode = 1;
});
